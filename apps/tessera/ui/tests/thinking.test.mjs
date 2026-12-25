// How hard a model thinks, in a word for a chat's header (src/lib/thinking.ts `levelNow`).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/thinking.ts', import.meta.url), 'utf8');
const lib = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(lib);
const at = (level, label, hint = '') => ({ level, label, hint });

test('the level by the name the model has for it', () => {
  const model = { thinking: [at('off', 'Off'), at('high', 'Deep (model default)')], default_thinking: 'high' };
  // "High" says enough beside a model's name, "Off" doesn't.
  assert.equal(lib.levelNow('off', model), 'Thinking off');
  assert.equal(lib.levelNow('high', model), 'Deep');
  // Nothing chosen: what the model does then. One it doesn't have: the closest, as the server takes it.
  assert.equal(lib.levelNow('auto', model), 'Deep');
  assert.equal(lib.levelNow('low', model), 'Deep');
});

test('"Server default" is what it comes to, or nothing', () => {
  const local = (hint) => ({ thinking: [at('auto', 'Server default', hint), at('low', 'Low')], default_thinking: 'auto' });
  assert.equal(lib.levelNow('auto', local('Use whatever the server is configured for (Extra high)')), 'Extra high');
  assert.equal(lib.levelNow('auto', local('Use whatever the server is configured for (High); the exact modes show once this model has run')), 'High');
  assert.equal(lib.levelNow('auto', local('Use whatever the server is configured for')), '');
});

test('a model without levels has none', () => {
  assert.equal(lib.levelNow('high', { thinking: [] }), '');
  assert.equal(lib.levelNow('high', undefined), '');
});
