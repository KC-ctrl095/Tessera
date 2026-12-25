import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/voice/route.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { outputLost } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const out = (...ids) => ids.map((deviceId) => ({ deviceId }));

test('opening the microphone or adding a device is not a lost output', () => {
  assert.equal(outputLost(out(), out('speaker')), false);
  assert.equal(outputLost(out('speaker'), out('speaker')), false);
  assert.equal(outputLost(out('speaker'), out('speaker', 'headphones')), false);
  // Labels and ids appear once the microphone is allowed.
  assert.equal(outputLost(out(''), out('default', 'speaker')), false);
});

test('a headset that switches profile is replaced, not lost', () => {
  assert.equal(outputLost(out('speaker', 'headset-music'), out('speaker', 'headset-call')), false);
});

test('unplugged headphones are a lost output', () => {
  assert.equal(outputLost(out('speaker', 'headphones'), out('speaker')), true);
  assert.equal(outputLost(out('default', 'speaker', 'headphones'), out('default', 'speaker')), true);
  assert.equal(outputLost(out('headphones'), out()), true);
});
