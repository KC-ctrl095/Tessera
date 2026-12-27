import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/helperStatus.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { helperStatus } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

for (const [label, info, expected] of [
  ['old server without queue or owner fields', { status: 'idle' }, 'ok'],
  ['zero-step answer without loaded report', { status: 'idle', steps: 0, helper_owner: 'tessera' }, 'ok'],
  ['finished with steps', { status: 'idle', steps: 5 }, 'ok'],
  ['accepted before the first step', { status: 'running', steps: 0 }, 'running'],
  ['really queued', { status: 'running', helper_queued: true }, 'waiting'],
  ['compacting', { status: 'compacting', helper_queued: true }, 'running'],
  ['at approval, not a slot wait', { status: 'awaiting_approval', helper_queued: true }, 'running'],
  ['idle with stale queue bit', { status: 'idle', helper_queued: true }, 'ok'],
  ['failed with stale queue bit', { status: 'error', helper_queued: true }, 'error'],
  ['stopped with stale queue bit', { status: 'interrupted', helper_queued: true }, 'stopped'],
  ['archived while busy', { status: 'running', archived: true, helper_queued: true }, 'unknown'],
]) test(label, () => assert.equal(helperStatus(info), expected));
