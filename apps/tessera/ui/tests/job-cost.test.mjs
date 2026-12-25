import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// The cost text is pure and does not need the browser's store or navigation.
const source = readFileSync(new URL('../src/lib/jobActions.ts', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { jobCost } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const job = { id: '', schedule: '@daily' };

test('the cost line counts runs without guessing the model', () => {
  assert.equal(jobCost(job), '1 run a day');
  assert.equal(jobCost({ ...job, bot_id: 'bot', schedule: '@every 5m' }), '288 runs a day');
  assert.equal(jobCost({ ...job, model: { provider: '@', model: 'utility' } }), '1 run a day');
});

test('the cost line distinguishes notification-only checks from prompt checks', () => {
  assert.equal(jobCost({ ...job, check: { notify: true } }), '1 run a day, no model');
  assert.equal(jobCost({ ...job, check: { notify: false } }), '1 run a day, uses a model only with output');
});
