// How often the page is drawn anew because chats are at work: the working signs (components/icons.tsx) and the seconds that
// count beside them (lib/sharedClock.ts), the real ones, on a made clock and a made screen. Every picture costs the whole
// window on some systems, and a page nobody sees must not be got ready for nobody.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

/** A page with `signs` working signs on it, for so many seconds. `shows` says at which moments the screen asks for pictures, `wall` what the computer's clock says. */
function page({ signs, seconds, shows = () => true, hidden = () => false, wall = (now) => now }) {
  let now = 0, changed = false, pictures = 0;
  const timers = [], frames = [], told = [], lit = new Map();
  const change = () => { changed = true; };
  const around = {
    Date: { now: () => wall(now) }, performance: { now: () => now },
    setInterval: (does, every) => timers.push({ does, every, next: now + every }),
    clearInterval: () => {},
    requestAnimationFrame: (does) => frames.push(does),
    document: { get hidden() { return hidden(now); }, addEventListener() {} },
    IntersectionObserver: class { constructor(says) { this.says = says; } observe(target) { this.says([{ target, isIntersecting: true }]); } },
  };
  let signals = 0;
  const solid = { // (sharedClock.ts makes two signals: the clock of the days, every 20 seconds, then the second)
    createSignal: (value) => { const second = signals++ > 0; return [() => value, (next) => { if (next !== value) (value = next), change(), second && told.push(now); }]; },
    createMemo: (does) => does, createEffect: (does) => does(), onCleanup() {},
  };
  const load = (file, deps) => {
    const js = ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React } }).outputText;
    const exports = {};
    runInNewContext(js, { ...around, exports, require: (id) => deps[id] });
    return exports;
  };
  const clock = load("lib/sharedClock.ts", { "solid-js": solid });
  now = 130; // (a chat begins its work at any moment, not with the clock)
  const { working } = load("components/icons.tsx", { "solid-js": solid, "../lib/sharedClock": clock, "../lib/util": { reducedMotion: () => false } });
  for (let n = 0; n < signs; n++) working({ dataset: new Proxy({}, { set: (on, key, value) => (change(), lit.set(n, [...(lit.get(n) ?? []), value]), (on[key] = value, true)) }) }, () => true);
  changed = false; told.length = 0; lit.clear();
  for (const end = now + seconds * 1000; now < end; now++) {
    for (const t of timers) if (now >= t.next) (t.next += t.every), t.does();
    if (now % 16 || !shows(now)) continue;
    frames.splice(0).forEach((does) => does());
    if (changed) pictures++, (changed = false);
  }
  return { pictures, told, lit: [...lit.values()] };
}

test("chats at work: a picture for every beat that changes something, the seconds in one of them", () => {
  const { pictures, told, lit } = page({ signs: 12, seconds: 20 });
  // Five beats a second, and one of the eight in a round looks like the one before it.
  assert.ok(pictures >= 85 && pictures <= 92, `${pictures} pictures in 20 seconds`);
  assert.ok(told.length >= 19 && told.length <= 20, `${told.length} seconds told of 20`);
  assert.equal(lit.length, 12);
  for (const sign of lit) assert.deepEqual(sign, lit[0], "all signs move with one another");
  assert.deepEqual(lit[0].slice(0, 7), ["1 2", "1 2 4", "1 2 3 4", "2 3 4", "3 4", "3", "1"], "once round the square, beat by beat");
});

test("nothing at work: the seconds come all the same", () => {
  const { pictures, told } = page({ signs: 0, seconds: 20 });
  assert.equal(told.length, 20);
  assert.ok(pictures <= 21, `${pictures} pictures in 20 seconds`);
});

test("where nobody sees the page nothing is done for a picture, and with the next one everything is right", () => {
  const away = page({ signs: 12, seconds: 60, shows: () => false });
  assert.equal(away.told.length + away.lit.length, 0, "changes on a page no picture is taken of");
  const back = page({ signs: 1, seconds: 60, shows: (now) => now > 59_000 });
  assert.ok(back.told[0] < 59_020 && back.told.length >= 1, `the second is told anew at ${back.told[0]} ms`);
  assert.ok(back.lit[0].length >= 5, "and the sign moves");
  const hidden = page({ signs: 0, seconds: 60, hidden: () => true });
  assert.equal(hidden.told.length, 0);
});

test("the computer's clock is set right by half a minute: the seconds go on", () => {
  for (const by of [-30_000, 30_000]) {
    const { told } = page({ signs: 1, seconds: 40, wall: (now) => 1e12 + now + (now > 10_000 ? by : 0) });
    const longest = Math.max(...told.map((at, n) => at - (told[n - 1] ?? 0)), 40_000 - told.at(-1));
    assert.ok(longest < 1500, `${longest} ms without a new second, set by ${by}`);
  }
});
