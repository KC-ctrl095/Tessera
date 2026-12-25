import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/usage-limits.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { creditLine, levelOf } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

test('available is not using until a window reaches its limit', () => {
  const credits = { status: 'available', balance: '1,000.00' };
  assert.equal(creditLine(credits, false), '1,000.00 credits left.');
  assert.equal(creditLine(credits, true), "Over the plan's limit. 1,000.00 credits left.");
  assert.equal(levelOf({ used_percent: 80 }, credits), 'warning');
  assert.equal(levelOf({ used_percent: 100 }, credits), 'credits');
  assert.equal(levelOf({ status: 'reached' }, { status: 'unlimited' }), 'credits');
});

test('unknown credits and missing balances are not zero', () => {
  assert.equal(creditLine(undefined, true), undefined);
  assert.equal(creditLine({ status: 'unlimited' }, true), "Over the plan's limit. Credits are unlimited.");
  assert.equal(creditLine({ status: 'available' }, true), "Over the plan's limit. Using credits.");
  assert.equal(creditLine({ status: 'available' }, false), 'Credits available.');
  assert.equal(levelOf({ used_percent: 100 }), 'reached');
});

test('a reported depletion wins over a balance', () => {
  const credits = { status: 'depleted', balance: '9.99' };
  assert.equal(creditLine(credits, true), 'Credits depleted.');
  assert.equal(creditLine({ status: 'unavailable' }, true), 'No credits available.');
  assert.equal(levelOf({ used_percent: 100 }, credits), 'reached');
});
