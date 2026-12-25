import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/visualFit.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const fit = {};
new Function('exports', js)(fit);
const sample = { height: 260, width: 270, content: true, narrow: false, clipped: false };
const drawn = (fields = {}) => fit.readDrawing({ ...sample, ...fields });

test('a height alone or malformed report never reveals a board', () => {
  for (const value of [null, undefined, { height: 90 }, { ...sample, height: Infinity }, { ...sample, content: 'yes' }]) {
    assert.equal(fit.readDrawing(value), null);
  }
});
test('a report counts for the width it was laid out at, a scrollbar aside, not for the one before a resize', () => {
  assert.ok(fit.laidOutAt(drawn(), 270));
  assert.ok(fit.laidOutAt(drawn({ width: 255 }), 270));
  assert.equal(fit.laidOutAt(drawn(), 620), false);
  assert.equal(fit.laidOutAt(drawn({ width: 620 }), 270), false);
});
test('a report says nothing in words of its own: what went wrong comes from our script alone', () => {
  assert.equal('errors' in drawn({ errors: ['a', 'b'] }), false);
  assert.equal(drawn({ fill: true }).fill, true);
  assert.equal(drawn({ fill: 'yes' }).fill, undefined);
});
test('the width a page needs is kept only when it is a whole number no smaller than its frame, and bounded', () => {
  assert.equal(drawn({ full: 371 }).full, 371);
  for (const full of [100, 1.5, '371', -1]) assert.equal(drawn({ full }).full, undefined);
  assert.equal(drawn({ full: 50_000 }).full, 4096);
  // An older page that doesn't say keeps reading as before.
  assert.deepEqual(drawn(), { ...sample, full: undefined });
});
test('a page that fits, or does not say what it needs, is laid out at the column', () => {
  assert.deepEqual(fit.layoutFor(undefined, 290), { width: 290, scale: 1 });
  assert.deepEqual(fit.layoutFor(291, 290), { width: 290, scale: 1 });   // a scrollbar's worth is not too wide
  assert.deepEqual(fit.layoutFor(200, 290), { width: 290, scale: 1 });
  assert.deepEqual(fit.layoutFor(900, 0), { width: 0, scale: 1 });   // no layout yet
});
test('a page wider than its column is drawn smaller, whole, with some room for its flexible parts', () => {
  // Fixed label and value columns that need 371 px, on half an unfolded phone (a 290 px column).
  for (const [need, column, width] of [[371, 290, 463], [460, 290, 467], [371, 368, 463], [700, 640, 780], [1000, 640, 1000], [1000, 290, 1000], [4096, 344, 4096]]) {
    const at = fit.layoutFor(need, column);
    assert.equal(at.width, width);
    assert.ok(Math.abs(at.width * at.scale - column) < 1e-9);
    // Up to 1.6 times its column its text stays readable.
    if (need <= column * 1.6) assert.ok(at.scale >= fit.READABLE, `${need} in ${column}: ${at.scale}`);
  }
});
test('a page asks for more width as its layout grows, and one that never stops asking is held', () => {
  const need = fit.widthNeed();
  assert.equal(need.more(drawn({ width: 290, full: 290 })), undefined);
  assert.equal(need.more(drawn({ width: 290, full: 371 })), 371);
  assert.equal(need.more(drawn({ width: 464, full: 500 })), 500);
  assert.equal(need.more(drawn({ width: 500, full: 500 })), undefined);
  const always = fit.widthNeed();
  let width = 290, asked = 0;
  for (let i = 0; i < 20; i++) {
    const more = always.more(drawn({ width, full: Math.round(width * 1.2) }));
    if (!more) continue;
    asked++;
    width = more;
  }
  assert.equal(asked, 1);
  // Nothing drawn says nothing about its width.
  assert.equal(fit.widthNeed().more(drawn({ content: false, full: 900 })), undefined);
  // A scrollbar that took some of it while it was measured is no need of the page: folded, it would be drawn smaller for it.
  assert.equal(fit.widthNeed().more(drawn({ width: 343, full: 358 }), 358), undefined);
  assert.equal(fit.widthNeed().more(drawn({ width: 343, full: 400 }), 358), 400);
});

test('enlarged a visual grows until its width or its height is full, and never shrinks for it', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`);
  near(fit.growth({ w: 680, h: 400 }, { w: 1250, h: 740 }), 1.84);      // a tablet: both at once
  near(fit.growth({ w: 680, h: 740 }, { w: 1250, h: 740 }), 1);         // as tall as the window already
  near(fit.growth({ w: 360, h: 400 }, { w: 890, h: 360 }), 1);          // a phone on its side
  near(fit.growth({ w: 360, h: 300 }, { w: 390, h: 800 }), 390 / 320);  // upright: laid out narrower, never under 320 px
  near(fit.growth({ w: 700, h: 100 }, { w: 5000, h: 1400 }), 2);        // an ultrawide screen: letters have an end
});
test('a page on the whole window: as wide as it needs, a little too tall it is drawn smaller, much taller it scrolls', () => {
  const room = { w: 890, h: 360 };
  let big = fit.filled({ w: 360, h: 400 }, room);
  assert.deepEqual(big.layout(), { width: 890, height: 360, scale: 1 });
  assert.equal(big.more(drawn({ width: 890, height: 400 })), true);
  assert.deepEqual(big.layout(), { width: 989, height: 400, scale: 0.9 });
  assert.equal(big.more(drawn({ width: 989, height: 400 })), false);
  // Said of the layout before: it changes nothing.
  assert.equal(big.more(drawn({ width: 890, height: 900 })), false);
  big = fit.filled({ w: 360, h: 1900 }, room);
  assert.equal(big.more(drawn({ width: 890, height: 1500 })), false);
  assert.equal(big.layout().scale, 1);
  big = fit.filled({ w: 360, h: 300 }, { w: 390, h: 800 });
  assert.equal(big.layout().width, 320);
  assert.equal(big.more(drawn({ width: 320, height: 330, full: 372 })), true);
  assert.equal(big.layout().width, 372);
  // One that uses any height gets the window as it is, and one that always asks for more ends somewhere.
  big = fit.filled({ w: 360, h: 300 }, room);
  assert.equal(big.more(drawn({ width: 1000, height: 300, fill: true })), true);
  assert.deepEqual(big.layout(), { width: 890, height: 360, scale: 1 });
  big = fit.filled({ w: 360, h: 300 }, room);
  let rounds = 0;
  while (big.more(drawn({ width: big.layout().width, height: Math.round(big.layout().height * 1.1) })) && rounds < 50) rounds++;
  assert.ok(rounds < 8, String(rounds));
});

test('enlarged, a bar between a label and a number keeps the room it had in the chat', () => {
  // A page with 394 px of columns and edges, what is left is the bar. On a phone and on half an unfolded one.
  for (const [column, room] of [[368, { w: 387, h: 840 }], [290, { w: 661, h: 700 }]]) {
    const chat = fit.layoutFor(394, column), at = fit.filled({ w: chat.width, h: 190 }, room, 394).layout();
    assert.ok(chat.width - 394 > 70, `in the chat ${chat.width}`);
    assert.ok((at.width - 394) * at.scale >= (chat.width - 394) * chat.scale, `${at.width - 394} px drawn at ${at.scale}`);
    assert.ok(at.scale > chat.scale && at.width * at.scale <= room.w + 1, `${at.scale} after ${chat.scale}`);
  }
  // It fitted in the chat and asks for more only on the narrower page a phone begins with: as wide as it was, never wider.
  const big = fit.filled({ w: 360, h: 300 }, { w: 390, h: 800 });
  assert.equal(big.more(drawn({ width: 320, height: 330, full: 330 })), true);
  assert.equal(big.layout().width, 360);
});

test('a drawing that gets taller when it is wider fits in the end, on a phone on its side', () => {
  const room = { w: 883, h: 348 };
  for (const [share, words] of [[0.3, 79], [0.32, 60], [0.25, 110]]) {
    const big = fit.filled({ w: 380, h: 380 * share + words }, room), tall = (width) => Math.ceil(width * share + words);
    let said = 0;
    while (big.more(drawn({ width: big.layout().width, height: tall(big.layout().width) })) && said < 12) said++;
    const at = big.layout(), over = tall(at.width) * at.scale - room.h;
    assert.ok(over < 0.8 && said < 6, `${share}: ${over} px too tall after ${said}`);
    assert.ok(at.width * at.scale > room.w * 0.9 && at.width * at.scale < room.w + 1, `${share}: ${at.width * at.scale} of ${room.w} wide`);
  }
});
