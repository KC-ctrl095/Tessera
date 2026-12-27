import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transform } from "lightningcss";
import ts from "typescript";

const js = ts.transpileModule(readFileSync(new URL("../src/lib/motion.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const css = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
const token = (name) => css.match(new RegExp(`^\\s+${name}: ([^;]+);`, "m"))[1];

function harness(says = token) {
  const api = {};
  const media = new EventTarget();
  media.matches = false;
  media.setReduced = (matches) => { media.matches = matches; media.dispatchEvent(new Event("change")); };
  const timers = new Map();
  const reads = [];
  runInNewContext(js, {
    exports: api,
    require: () => ({ motionPreference: () => media, reducedMotion: () => media.matches }),
    document: { documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue(key) { reads.push(key); return says(key); } }),
    setTimeout(fn, duration) { const id = {}; timers.set(id, { fn, duration }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  return { api, media, timers, reads };
}
function event(type, properties) {
  return Object.assign(new Event(type), properties);
}

test("script reads each motion token once and uses the CSS duration and curve", () => {
  const { api, reads } = harness();
  const el = { animate: (_, options) => options };
  for (let i = 0; i < 2; i++) {
    const animation = api.move(el, [], "--t-slow");
    assert.equal(animation.duration, Number.parseFloat(token("--t-slow")));
    assert.equal(animation.easing, token("--ease-out"));
  }
  assert.deepEqual(reads.sort(), ["--ease-out", "--t-slow"]);
});

test("a duration is the same in the built page, which writes it shorter", () => {
  const built = transform({ filename: "tokens.css", code: Buffer.from(css), minify: true }).code.toString();
  const short = (name) => built.match(new RegExp(`${name}:([^;}]+)`))[1];
  const { api } = harness(short);
  assert.notEqual(short("--t"), token("--t"));
  for (const [speed, ms] of [["--t-fast", 120], ["--t", 160], ["--t-slow", 220]]) {
    assert.equal(api.motionMs(speed), ms);
    assert.equal(harness().api.motionMs(speed), ms);
    assert.equal(api.move({ animate: (_, options) => options }, [], speed).duration, ms);
  }
});

test("the named end event wins over the missing-event fallback", () => {
  const { api, timers } = harness();
  const el = new EventTarget();
  let finished = 0;
  api.afterMotion(el, "animation", "leave", "--t", () => finished++);
  el.dispatchEvent(event("animationend", { animationName: "arrive" }));
  assert.equal(finished, 0);
  el.dispatchEvent(event("animationend", { animationName: "leave" }));
  el.dispatchEvent(event("animationend", { animationName: "leave" }));
  assert.equal(finished, 1);
  assert.equal(timers.size, 0);
  api.afterMotion(el, "transition", "transform", "--t", () => finished++);
  const [{ fn, duration }] = timers.values();
  assert.ok(duration > Number.parseFloat(token("--t")));
  fn();
  el.dispatchEvent(event("transitionend", { propertyName: "transform" }));
  assert.equal(finished, 2);
  assert.equal(timers.size, 0);
});

test("switching to reduced motion settles pending exits and skips new motion", () => {
  const { api, media, timers } = harness();
  const el = new EventTarget();
  let finished = 0;
  api.afterMotion(el, "transition", "opacity", "--t", () => finished++);
  assert.equal(api.scrollBehavior(), "smooth");
  media.setReduced(true);
  assert.equal(finished, 1);
  assert.equal(timers.size, 0);
  api.afterMotion(el, "transition", "opacity", "--t", () => finished++);
  assert.equal(finished, 2);
  assert.equal(api.scrollBehavior(), "auto");
  el.animate = () => assert.fail("animation ran in reduced motion");
  assert.equal(api.move(el, [], "--t"), undefined);
});

test("a motion that is over lets go of the element it moved", async () => {
  const { api } = harness();
  const start = (...rest) => {
    const a = { cancelled: 0, cancel() { this.cancelled++; } };
    a.finished = new Promise((done, fail) => { a.end = () => done(a); a.fail = fail; });
    assert.equal(api.move({ animate: () => a }, [], "--t", ...rest), a);
    return a;
  };
  const settled = () => new Promise((done) => setTimeout(done));
  const plain = start(), held = start("--ease", "forwards"), dropped = start();
  await settled();
  assert.equal(plain.cancelled, 0, "not before its end");
  plain.end();
  held.end();
  dropped.fail(new Error("cancelled"));
  await settled();
  assert.equal(plain.cancelled, 1);
  assert.equal(held.cancelled, 0, "one that holds its last picture stays until its owner lets go");
  api.letGo(held);
  assert.equal(held.cancelled, 1);
});
