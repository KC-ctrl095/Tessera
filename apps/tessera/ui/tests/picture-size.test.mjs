// A picture's size from its first bytes (src/lib/pictureSize.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const lib = {};
new Function('exports', ts.transpileModule(readFileSync(new URL('../src/lib/pictureSize.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(lib);
const size = (...parts) => lib.pictureSize(`data:image/x;base64,${Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)))).toString('base64')}`);
const zeros = (n) => new Array(n).fill(0);

test('every kind a message can have says its size at its beginning', () => {
  assert.deepEqual(size([0x89], 'PNG\r\n\x1a\n', [0, 0, 0, 13], 'IHDR', [0, 0, 5, 0, 0, 0, 2, 0xd0], zeros(8)), [1280, 720]);
  assert.deepEqual(size('GIF89a', [0x40, 1, 0xf0, 0], zeros(8)), [320, 240]);
  assert.deepEqual(size('RIFF', zeros(4), 'WEBPVP8X', zeros(8), [0xff, 4, 0, 0xcf, 2, 0]), [1280, 720]);
  assert.deepEqual(size('RIFF', zeros(4), 'WEBPVP8 ', zeros(7), [0x9d, 1, 0x2a], [0, 5, 0xd0, 2]), [1280, 720]);
  assert.deepEqual(size('RIFF', zeros(4), 'WEBPVP8L', zeros(4), [0x2f], [0xff, 0xc4, 0xb3, 0, 0]), [1280, 720]);
});
test('a JPEG says it after the notes a camera puts first, however it is stored', () => {
  const frame = (kind) => [0xff, kind, 0, 17, 8, 0x0c, 0, 0x10, 0, 3, ...zeros(12)];
  assert.deepEqual(size([0xff, 0xd8, 0xff, 0xe0, 0, 16], zeros(14), [0xff, 0xe1, 0x40, 0], zeros(0x3ffe), [0xff, 0xc4, 0, 4, 0, 0], frame(0xc0)), [4096, 3072]);
  assert.deepEqual(size([0xff, 0xd8], frame(0xc2)), [4096, 3072]);
});
test('what says nothing, or is cut off before it does, is not guessed', () => {
  assert.equal(size([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xf0], zeros(100)), undefined);
  assert.equal(size('<svg xmlns="http://www.w3.org/2000/svg">'), undefined);
  assert.equal(size([0x89], 'PNG\r\n\x1a\n', zeros(20)), undefined);
  assert.equal(lib.pictureSize('data:image/png;base64,'), undefined);
  assert.equal(lib.pictureSize('data:image/png;base64,***'), undefined);
});
