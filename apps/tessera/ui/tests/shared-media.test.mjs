// What a shared file is in the chat, and the frame it gets before its bytes are here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const load = (name, req = () => ({})) => {
  const js = ts.transpileModule(readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const out = {};
  new Function('exports', 'require', js)(out, req);
  return out;
};
const media = load('mediaFrame');
const kind = (name, mime = 'application/octet-stream') => media.mediaKind({ name, mime });

test('pictures, videos and recordings are seen or heard in the chat, by type or by name', () => {
  assert.equal(kind('box', 'image/png'), 'picture');
  assert.equal(kind('IMG_1.JPG'), 'picture');
  assert.equal(kind('box', 'video/mp4'), 'video');
  assert.equal(kind('walk.mov'), 'video');
  assert.equal(kind('note', 'audio/ogg'), 'audio');
  assert.equal(kind('note.m4a'), 'audio');
});
test('documents, and pictures the web engines cannot read, keep their card', () => {
  for (const [name, mime] of [['a.pdf', 'application/pdf'], ['a.txt', 'text/plain'], ['a.png.zip', 'application/zip'], ['a.heic', 'image/heic'], ['a.tiff', 'image/tiff'], ['part.stl', 'model/stl']]) {
    assert.equal(kind(name, mime), undefined, name);
  }
});
test('a frame has the file\'s own shape, never wider than the file or its column', () => {
  const s = media.mediaShape(900, 1200);
  assert.equal(s['aspect-ratio'], '900 / 1200');
  assert.match(s.width, /^min\(100%, 900px, calc\(var\(--media-max\) \* 0\.7500\)\)$/);
});
test('a big file waits for a tap, much sooner where data costs money', () => {
  for (const [mb, metered, waits] of [[29, false, false], [31, false, true], [4, true, false], [6, true, true]]) assert.equal(media.waitsForTap(mb << 20, metered), waits);
});
test('a visual little taller than its share is shown whole', () => {
  const { closedHeight } = load('frameMemory');
  assert.equal(closedHeight(690, 600), 690);   // 15 %
  assert.equal(closedHeight(700, 600), 600);
  assert.equal(closedHeight(358, 300), 358);   // 60 px on a small screen
  assert.equal(closedHeight(365, 300), 300);
});
test('a size counts only when the server told both sides', () => {
  assert.deepEqual(media.mediaSize({ width: 900, height: 1200 }), [900, 1200]);
  for (const f of [{}, { width: 900 }, { width: 0, height: 10 }]) assert.equal(media.mediaSize(f), undefined);
});
test('a page sized to its own frame is held at its first height; one that loads more is not', () => {
  const quiet = { addEventListener() {}, hidden: false };
  Object.assign(globalThis, { window: quiet, document: quiet });
  const memory = load('frameMemory', () => ({ lsGet: (_, d) => d, lsSet() {} }));
  const { sizeGuard } = load('visualFrame', (name) => (/frameMemory/.test(name) ? memory : { lsGet: (_, d) => d, lsSet() {} }));
  // What each kind of page says in the frame it got (a page speaks only when that changed), at each of its own changes.
  const settle = (page, changes = 1) => {
    const guard = sizeGuard(280);
    let now = { frame: 280, shown: 280 }, said, times = 0;
    for (let i = 0; i < changes; i++) {
      for (let says; (says = Math.ceil(page(now.frame, i))) !== said && ++times < 400;) now = guard.next((said = says)) ?? now;
    }
    return { ...now, said, times };
  };
  const shown = (...a) => settle(...a).shown;
  assert.equal(shown((h) => h + 48), 328, 'full height with padding');
  assert.equal(shown((h) => h + 4), 284, 'a canvas as tall as the window, on a line of text');
  assert.equal(shown((h) => 2 * h + 16), 576, 'a part twice the height of the window');
  assert.equal(shown((h) => 10 * h), 2800, 'ten times, past the most a figure takes');
  assert.equal(shown(() => 3000), 3000);
  assert.equal(shown((h, i) => [400, 700, 900, 1500, 1620][i], 5), 1620, 'a list that fills in');
  assert.equal(shown((h, i) => 88 + 44 * i, 30), 88 + 44 * 29, 'a list that gets a row at a time');
  assert.equal(shown((h, i) => 100 * 2 ** i, 7), 6400, 'a list twice as long every time');
  assert.equal(shown((h, i) => 44 * [2, 3, 4, 5, 6, 7, 6, 3, 1][i], 9), 44, 'a slider moved up and back');
  assert.equal(shown((h, i) => Math.max(h, i ? 900 : 0) + 40, 2), 940, 'held at its first height, it still opens for more in it');
  // Sized to a part of its window: as tall as that part of the frame it began in, not a strip, and none of it cut.
  assert.deepEqual(settle((h) => 0.8 * h), { frame: 280, shown: 224, said: 224, times: 1 }, 'a chart of 80vh');
  assert.deepEqual(settle((h) => h - 40), { frame: 280, shown: 240, said: 240, times: 1 }, 'calc(100vh - 40px)');
  const mixed = settle((h) => 88 + 0.8 * h);
  assert.ok(mixed.shown === mixed.said && Math.abs(mixed.shown - 440) < 20 && mixed.times <= 5, `a heading, a chart of 80vh and a note: ${JSON.stringify(mixed)}`);
  // Whatever a page does to its own height, it is shown whole.
  let seed = 7;
  const any = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 2000; run++) {
    const row = [1, 22, 44][run % 3], heights = [60 + any(300)];
    while (heights.length < 40) heights.push(Math.max(40, heights.at(-1) + row * (1 + any(row === 1 ? 300 : 5)) - (run % 2 ? any(400) : 0)));
    const end = settle((h, i) => heights[i], heights.length);
    assert.equal(end.shown, end.said, heights.join(' '));
  }
});
test('a visual a little taller than its share is shown whole; a much taller one takes its share', () => {
  const memory = load('frameMemory', () => ({ lsGet: (_, d) => d, lsSet() {} }));
  assert.equal(memory.capFor(800), 640);
  assert.equal(memory.closedHeight(500, 640), 500);
  assert.equal(memory.closedHeight(700, 640), 700);
  assert.equal(memory.closedHeight(3000, 640), 640);
});
