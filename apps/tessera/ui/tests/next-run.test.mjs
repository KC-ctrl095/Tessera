// JobEditor.tsx: "Left open until that time is over, the form says the one after it." The two statements of the form itself, with
// the real solid-js and a stand-in for the server. `@every 1m` means "a minute from now" there (crates/core jobs.rs `next_run`), so
// every answer is another number.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import * as solid from '../node_modules/solid-js/dist/solid.js';

const source = readFileSync(new URL('../src/components/JobEditor.tsx', import.meta.url), 'utf8');
const from = source.indexOf('  const [planned'), end = source.indexOf('  const next = () =>', from);
const js = ts.transpileModule(source.slice(from, end), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;

for (const [ahead, most] of [[0, 2], [90_000, 3]])
  test(`the form asks for the next run now and then, on a device whose clock is ${ahead / 1000} s ahead of the server's`, async () => {
    let asked = 0;
    const call = async () => { asked++; await new Promise((r) => setTimeout(r, 5)); return Date.now() - ahead + 60_000; };
    const [clock] = solid.createSignal(Date.now());
    const j = () => ({ enabled: true, schedule: '@every 1m' });
    await solid.createRoot(async (dispose) => {
      new Function('createResource', 'createEffect', 'on', 'j', 'asSaved', 'validSchedule', 'planOf', 'call', 'clock', js)(solid.createResource, solid.createEffect, solid.on, j, () => false, () => true, () => ({ on: 'every' }), call, clock);
      await new Promise((r) => setTimeout(r, 1000));
      dispose();
    });
    assert.ok(asked <= most, `${asked} questions in one second`);
  });
