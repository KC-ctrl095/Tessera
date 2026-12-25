import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/browserScroll.ts", import.meta.url), "utf8");
const { BrowserScroll } = await import(`data:text/javascript,${encodeURIComponent(ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }))}`);
const point = { x: 70, y: 230 };
const page = (y, pageH = 1500) => ({ x: 0, y, width: 412, height: 900, pageH });
const shown = (m, y) => y - m.shift().y;

function ticks(m, from, to) {
  for (let t = from; t <= to; t += 16) m.tick(t);
}

test("the picture starts moving before the host and a new frame does not move it again", () => {
  const m = new BrowserScroll();
  m.frame(page(0), 0);
  m.move("touch", 0, 16, point, 10);
  m.tick(26);
  const at = shown(m, 0);
  assert.ok(at >= 8 && at < 16);
  m.frame(page(10), 125);
  assert.equal(shown(m, 10), at);
  m.tick(141);
  assert.equal(shown(m, 10), 16);
});

test("a missed spot comes back, stays put on the next drag, and is forgotten on navigation", () => {
  const m = new BrowserScroll();
  m.frame(page(0), 0);
  m.move("touch", 0, 75, point, 10)(1, 10);
  m.move("touch", 0, 45, point, 26)(2, 26);
  ticks(m, 26, 125);
  assert.ok(shown(m, 0) > 10 && shown(m, 0) <= 65);
  m.frame(page(0), 135, 1);
  m.tick(145);
  assert.ok(shown(m, 0) > 10, "one echoed picture isn't enough");
  m.frame(page(0), 160, 2);
  ticks(m, 162, 490);
  assert.equal(shown(m, 0), 0);
  m.interrupt();
  m.move("touch", 0, 120, point, 500);
  m.tick(516);
  assert.equal(shown(m, 0), 0);
  m.reset(true);
  m.frame(page(0), 600);
  m.move("touch", 0, 120, point, 610);
  m.tick(626);
  assert.ok(shown(m, 0) > 10);
});

test("no page bounds or no scroll room never shifts a stationary document", () => {
  for (const kind of ["touch", "wheel"]) {
    const m = new BrowserScroll();
    const unknown = { ...page(0), pageH: undefined };
    m.frame(unknown, 0);
    m.move(kind, 0, 60, point, 10)(1, 10);
    m.tick(26);
    assert.equal(m.shift().y, 0, `${kind}: first frame has no page size yet`);
    m.frame(page(0, 900), 30, 1);
    m.tick(45);
    assert.equal(m.shift().y, 0, `${kind}: next frame confirms no scroll room`);
  }
});

test("an older host can still confirm movement without page bounds", () => {
  const m = new BrowserScroll();
  const oldPage = (y) => ({ ...page(y), pageH: undefined });
  m.frame(oldPage(0), 0);
  m.move("wheel", 0, 70, point, 10);
  m.tick(26);
  assert.equal(m.shift().y, 0);
  m.frame(oldPage(35), 45);
  m.tick(60);
  assert.ok(m.shift().y < 0);
});

test("at a known end the wheel has no outward travel, but can move back", () => {
  const m = new BrowserScroll();
  m.frame(page(600), 0);
  m.move("wheel", 0, 180, point, 10);
  ticks(m, 26, 250);
  assert.equal(shown(m, 600), 600);
  m.move("wheel", 0, -20, point, 260);
  m.tick(276);
  assert.ok(shown(m, 600) < 600);
});

test("when an older host stops following, the guess retreats even while a finger keeps moving", () => {
  const m = new BrowserScroll();
  const unknown = (y) => ({ ...page(y), pageH: undefined });
  m.frame(unknown(80), 0);
  m.move("touch", 0, 14, point, 16);
  m.tick(32);
  m.frame(unknown(94), 105);
  for (let t = 112; t <= 2000; t += 16) {
    m.move("touch", 0, 9, point, t);
    m.tick(t);
  }
  assert.equal(shown(m, 94), 94);
});

test("a confirmed flick glides in bounded steps and rests exactly at the page end", () => {
  const m = new BrowserScroll();
  m.frame(page(420), 0);
  for (let t = 16; t <= 112; t += 16) {
    m.move("touch", 0, 16, point, t)(t, t);
    m.tick(t);
  }
  m.frame(page(436), 115, 16);
  m.tick(128);
  assert.equal(m.release(130, false, true), true);
  const atRelease = shown(m, 436);
  let last = atRelease;
  const steps = [];
  for (let t = 144; t <= 336; t += 16) {
    m.tick(t);
    const step = m.takeStep();
    if (step) steps.push(step);
    const y = shown(m, 436);
    assert.ok(y >= last - 1e-9 && y - last <= 24 + 1e-9 && y <= 600);
    last = y;
  }
  assert.ok(last - atRelease > 24);
  assert.equal(last, 600);
  assert.deepEqual(steps.at(-1), { axis: "y", position: 600 });
  assert.ok(steps.length > 1);
  m.frame(page(600), 355);
  assert.equal(shown(m, 600), 600);
  ticks(m, 368, 800);
  assert.equal(shown(m, 600), 600);
});

test("a real picture that passes the guess is never held back", () => {
  for (const direction of [1, -1]) {
    const m = new BrowserScroll();
    m.frame(page(300), 0);
    m.move("touch", 0, direction * 20, point, 16);
    m.tick(32);
    m.frame(page(300 + direction * 100), 100);
    assert.equal(m.shift().y, 0);
    m.tick(116);
    assert.equal(m.shift().y, 0);
    m.release(117, false);
    m.frame(page(300 + direction * 200), 125);
    m.tick(132);
    assert.equal(m.shift().y, 0);
    assert.equal(m.takeStep(), undefined);
  }
});

test("a confirmed axis starts uncapped on the next gesture, not the other axis or a new page", () => {
  const m = new BrowserScroll();
  const wide = (y) => ({ ...page(y), pageW: 1300 });
  m.frame(wide(0), 0);
  m.move("touch", 0, 25, point, 16);
  m.tick(32);
  m.frame(wide(25), 90);
  m.interrupt();
  m.move("touch", 0, 160, point, 100);
  m.tick(116);
  assert.equal(shown(m, 25), 185);
  // Too slow to take over; trust alone doesn't turn every drag into a flick.
  assert.equal(m.release(117, false, true), false);
  m.move("wheel", 160, 0, point, 122);
  m.tick(138);
  assert.ok(m.shift().x < 0 && m.shift().x >= -56);
  m.reset(true);
  m.frame(wide(0), 150);
  m.move("touch", 0, 160, point, 166);
  m.tick(182);
  assert.ok(shown(m, 0) <= 56);
});

test("a confirming picture can teach trust after the first guess already returned to rest", () => {
  const m = new BrowserScroll();
  m.frame(page(0), 0);
  m.move("touch", 0, 50, point, 16);
  ticks(m, 32, 1500);
  assert.equal(shown(m, 0), 0);
  m.move("touch", 0, 80, point, 1510);
  assert.equal(m.frame(page(40), 1515), true);
  m.tick(1525);
  assert.equal(shown(m, 40), 130);
  m.interrupt();
  m.move("touch", 0, 100, point, 1530);
  m.tick(1546);
  assert.equal(shown(m, 40), 230);
});

test("a viewport-sized page doesn't guess a document scroll", () => {
  const m = new BrowserScroll();
  m.frame({ ...page(0, 900), pageW: 412 }, 0);
  m.move("touch", 0, 120, point, 10);
  m.move("touch", 0, 120, point, 26);
  m.tick(42);
  assert.equal(m.release(43, false, true), false);
  assert.deepEqual(m.shift(), { x: 0, y: 0 });
});


test("a slow first picture sees a growing guess, and echo subtracts the reflected input", () => {
  const m = new BrowserScroll();
  m.frame(page(0), 0);
  for (let i = 1; i <= 12; i++) {
    m.move("touch", 0, 22, point, i * 40)(i, i * 40);
    m.tick(i * 40 + 8);
  }
  assert.ok(shown(m, 0) >= 230, "holds no hard cap while waiting for the first picture");
  m.frame(page(80), 520, 4);
  m.tick(525);
  assert.equal(shown(m, 80), 264, "catches the finger on the first follow");
  m.frame(page(120), 560, 6);
  m.tick(570);
  assert.equal(shown(m, 120), 252, "corrects for the twelve pixels the host lost to touch slop");
});

test("old pictures do not prove a miss, and a timeout cannot poison the next gesture", () => {
  const m = new BrowserScroll();
  m.frame(page(0), 0);
  m.move("touch", 0, 100, point, 16)(2, 16);
  m.frame(page(0), 330, 1);
  m.frame(page(0), 530, 1);
  ticks(m, 32, 960);
  assert.equal(shown(m, 0), 100);
  ticks(m, 976, 1480);
  assert.equal(shown(m, 0), 0);
  m.interrupt();
  m.move("touch", 0, 100, point, 1499)(3, 1499);
  m.tick(1515);
  assert.ok(shown(m, 0) > 20);
});

function trusted(y = 105, height = 4000) {
  const m = new BrowserScroll();
  m.frame(page(y - 25, height), 0);
  m.move("wheel", 0, 25, point, 10)(1, 10);
  m.frame(page(y, height), 80, 1);
  m.tick(96);
  m.interrupt();
  return m;
}

function quick(m, start, spot = point, delta = 25, seq = 2) {
  for (let i = 0; i < 4; i++) {
    const t = start + i * 16;
    m.move("touch", 0, delta, spot, t)?.(seq + i, t);
    m.tick(t + 8);
  }
  return m.release(start + 59, false, true);
}

test("a trusted short flick starts immediately but cannot scroll the host before a matching echo", () => {
  const m = trusted();
  assert.equal(quick(m, 100), true);
  const release = shown(m, 105);
  m.frame(page(115, 4000), 175, 1);
  assert.equal(shown(m, 115), release, "the previous gesture's frame cannot rebase the glide");
  m.tick(176);
  assert.ok(shown(m, 115) > release);
  assert.equal(m.takeStep(), undefined);
  const before = shown(m, 115);
  m.frame(page(270, 4000), 220, 5);
  assert.equal(shown(m, 270), before, "a late raw drag frame does not jump the curve");
  m.tick(220);
  assert.ok(shown(m, 270) - before <= 24);
  let step;
  for (let t = 236; t < 1000; t += 16) {
    m.tick(t);
    step = m.takeStep() ?? step;
  }
  assert.ok(step.position > 270);
  m.frame(page(step.position, 4000), 1010);
  m.tick(1026);
  assert.ok(Math.abs(shown(m, step.position) - step.position) <= 1);
});

test("a trusted inner-list flick needs two distinct fresh echoes to undo and remember the spot", () => {
  const m = trusted();
  assert.equal(quick(m, 100), true);
  m.frame(page(105, 4000), 280, 3);
  m.frame(page(105, 4000), 285, 2);
  m.frame(page(105, 4000), 290, 3);
  ticks(m, 300, 396);
  assert.ok(shown(m, 105) > 205);
  assert.equal(m.takeStep(), undefined);
  m.frame(page(105, 4000), 414, 5);
  ticks(m, 430, 900);
  assert.equal(m.takeStep(), undefined);
  assert.equal(shown(m, 105), 105);
  m.interrupt();
  assert.equal(quick(m, 910, point, 25, 6), false, "the second flick here sends a plain end");
  assert.equal(shown(m, 105), 105);
  m.interrupt();
  assert.equal(quick(m, 1010, { x: 190, y: 230 }, 25, 10), true, "trust remains at a different spot");
});

test("a second flick stops the old steps and keeps trust while its pictures catch up", () => {
  const m = trusted();
  assert.equal(quick(m, 100), true);
  m.frame(page(180, 4000), 185, 5);
  m.tick(192);
  const pending = m.takeStep().position;
  m.interrupt();
  m.tick(205);
  assert.equal(m.takeStep(), undefined);
  assert.equal(quick(m, 220, point, 25, 6), true);
  m.frame(page(pending, 4000), 340, 6);
  m.tick(344);
  assert.equal(m.takeStep(), undefined, "the earlier glide is not evidence for the second drag");
  m.frame(page(pending + 80, 4000), 365, 9);
  m.tick(368);
  assert.ok(m.takeStep().position > pending);
});

test("first, horizontal, and outward edge flicks leave the browser in charge", () => {
  const untrusted = new BrowserScroll();
  untrusted.frame(page(0), 0);
  assert.equal(quick(untrusted, 100), false);
  const m = trusted();
  for (let i = 0; i < 4; i++) {
    m.frame({ ...page(105, 4000), pageW: 412 }, 100 + i * 16);
    m.move("touch", 25, 5, point, 101 + i * 16);
  }
  assert.equal(m.release(160, false, true), false);
  assert.equal(m.shift().x, 0);
  for (const [y, delta] of [[0, -25], [3100, 25]]) {
    m.frame(page(y, 4000), 200);
    m.interrupt();
    assert.equal(quick(m, 210, point, delta), false);
    assert.equal(shown(m, y), y);
  }
});
