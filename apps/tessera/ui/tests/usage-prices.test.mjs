import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/usage-prices.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { modelUsageRows, usagePriceText } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const normal = { provider: 'openai-codex', model: 'gpt-6.2-astra', price: { input: 8, output: 40 } };
const fast = { ...normal, fast: true, price: { input: 16, output: 80 } };

test('use the split rows when present, not the totals plus the split rows', () => {
  const by_model = [{ ...normal, totals: { requests: 2 } }];
  const by_model_tier = [normal, fast];
  assert.deepEqual(modelUsageRows({ by_model }), by_model);
  assert.deepEqual(modelUsageRows({ by_model, by_model_tier }), [normal, fast]);
});

test('rates are visible without hover, and the standard fallback is named', () => {
  assert.equal(usagePriceText(normal), '$8 in · $40 out');
  assert.equal(usagePriceText(fast), '$16 in · $80 out');
  assert.equal(usagePriceText({ ...normal, fast: true, fast_price_fallback: true }), '$8 in · $40 out (standard rate)');
  assert.equal(usagePriceText({ ...fast, fast_price_fallback: true, price: undefined }), undefined);
  assert.equal(usagePriceText({ ...fast, price: undefined }), undefined);
  assert.equal(usagePriceText({ ...normal, price: { input: 0, output: 0 } }), '$0 in · $0 out');
});
