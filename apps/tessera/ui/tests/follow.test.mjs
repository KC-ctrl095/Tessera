import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/lib/follow.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function transcript(repin = 1) {
  const el = Object.assign(new EventTarget(), { scrollTop: 0, scrollHeight: 1000, clientHeight: 100, closest: () => null });
  const exports = {};
  let timer, frame;
  const window = new EventTarget();
  runInNewContext(js, {
    exports, window, Element: EventTarget, performance,
    setTimeout(fn) { timer = fn; return fn; },
    clearTimeout(fn) { if (timer === fn) timer = undefined; },
    requestAnimationFrame(fn) { frame = fn; return 1; },
  });
  let captured = 0, moved = 0;
  const follow = new exports.Follow(el, { repin, onReaderScroll() { captured++; }, onMoved() { moved++; } });
  follow.attach();
  const scroll = () => { el.dispatchEvent(new Event('scroll')); frame?.(); };
  const wheel = dy => {
    el.dispatchEvent(Object.assign(new Event('wheel'), { deltaX: 0, deltaY: dy }));
    el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + dy);
    scroll();
  };
  return { follow, el, window, wheel, scroll, settle: () => timer?.(), captured: () => captured, moved: () => moved };
}

test('a pointer resting on the text suspends following before a selection drag', () => {
  const { follow, el, window } = transcript();
  el.getBoundingClientRect = () => ({ right: 600 });
  el.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'mouse', clientX: 100, clientY: 50, button: 0 }));
  el.scrollHeight += 300;
  follow.stick();
  assert.equal(el.scrollTop, 900);
  window.dispatchEvent(new Event('pointerup'));
  assert.equal(el.scrollTop, 1200);
});

test('Home interrupts a pending page and holds the start through delayed scroll and streaming', () => {
  const { follow, el, wheel, scroll, settle, captured } = transcript();
  wheel(-100);
  wheel(100); // return to the old end, still waiting to settle
  const home = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Home' });
  el.dispatchEvent(home);
  assert.equal(home.defaultPrevented, true);
  assert.equal(el.scrollTop, 0);
  assert.equal(captured(), 3);
  el.scrollHeight += 120;
  follow.stick();
  scroll(); settle();
  assert.equal(follow.following, false);
  assert.equal(el.scrollTop, 0);
  assert.equal(captured(), 3);
  el.dispatchEvent(Object.assign(new Event('keydown'), { key: 'End' }));
  assert.equal(el.scrollTop, 1020);
  assert.equal(follow.following, true);
});

test('End asks for the latest even if the reader has not scrolled away from the reply opening', () => {
  const el = Object.assign(new EventTarget(), { scrollTop: 0, scrollHeight: 1000, clientHeight: 100, closest: () => null });
  const exports = {};
  runInNewContext(js, { exports, window: new EventTarget(), Element: EventTarget, clearTimeout() {} });
  const at = [];
  new exports.Follow(el, { onChange: value => at.push([value, el.scrollTop]) });
  el.dispatchEvent(Object.assign(new Event('keydown'), { key: 'End' }));
  assert.deepEqual(at, [[true, 0]]);
  assert.equal(el.scrollTop, 900);
});

test('a small scroll up holds, and a small gap on the way down is not the end', () => {
  const { follow, el, wheel, settle } = transcript();
  wheel(-10);
  assert.equal(follow.following, false);
  settle();
  assert.equal(el.scrollTop, 890);
  wheel(5);
  settle();
  assert.equal(follow.following, false);
  wheel(5);
  settle();
  assert.equal(follow.following, true);
  el.scrollHeight += 80;
  follow.stick();
  assert.equal(el.scrollTop, 980);
});

test('finishing an upward gesture never reattaches a detached view', () => {
  const { follow, el, wheel, settle } = transcript(24);
  wheel(-40);
  settle();
  el.scrollHeight -= 30;
  follow.stick();
  wheel(-5);
  settle();
  assert.equal(follow.following, false);
});

test('layout clamping and anchoring do not replace the last reading position', () => {
  const { follow, el, wheel, settle, scroll, captured } = transcript();
  wheel(-40);
  settle();
  assert.equal(captured(), 1);
  el.scrollHeight -= 150;
  el.scrollTop = 750;
  scroll();
  el.scrollHeight += 220;
  el.scrollTop += 220;
  scroll();
  assert.equal(follow.following, false);
  assert.equal(captured(), 1);
});

test('reaching the end follows it again, whatever arrives meanwhile and however late the scroll is told', () => {
  // The end as it was when the reader pushed counts: the reply goes on growing while the page scrolls there.
  const late = transcript();
  late.wheel(-300); late.settle();
  assert.equal(late.follow.following, false);
  late.el.dispatchEvent(Object.assign(new Event('wheel'), { deltaX: 0, deltaY: 300 }));
  late.settle(); // the gesture counts as over before its scroll is told
  late.el.scrollHeight += 400;
  late.el.scrollTop = 900;
  late.scroll();
  assert.equal(late.follow.following, true);
  assert.equal(late.el.scrollTop, 1300);
  // Pushing on at the end, where nothing scrolls and no event says so.
  const still = transcript();
  still.wheel(-300); still.settle();
  still.el.scrollTop = 900; // somebody else's move, told to nobody
  still.el.dispatchEvent(Object.assign(new Event('wheel'), { deltaX: 0, deltaY: 40 }));
  still.settle(); still.settle();
  assert.equal(still.follow.following, true);
  // Pushed further than the page goes: a busy browser holds the scroll to the end as it last drew it, some frames ago.
  const push = {
    wheel: (el, by) => el.dispatchEvent(Object.assign(new Event('wheel'), { deltaX: 0, deltaY: by })),
    // (Each of its moves is told twice until the browser scrolls by itself: as a pointer's, then as a touch's.)
    finger: (el, by) => { for (const [type, y] of [['touchstart', 700], ['pointermove', 700 - by / 2], ['touchmove', 700 - by / 2], ['pointermove', 700 - by], ['touchmove', 700 - by], ['touchend']]) el.dispatchEvent(Object.assign(new Event(type), type === 'pointermove' ? { pointerType: 'touch', isPrimary: true, clientY: y } : { touches: y == null ? [] : [{ clientY: y }] })); },
  };
  for (const [by, follows] of [[600, true], [300, false]]) for (const how of Object.keys(push)) {
    const busy = transcript(24);
    busy.wheel(-300); busy.settle();
    busy.el.scrollHeight += 200; // drawn a moment later
    push[how](busy.el, by);
    busy.el.scrollTop = 900;
    busy.scroll(); busy.settle();
    assert.equal(busy.follow.following, follows, `${how}, ${by} px`);
    assert.equal(busy.el.scrollTop, follows ? 1100 : 900);
  }
  // The browser can have moved the page for a push before it tells of it: that counts once, and 100 px above the end is not the end.
  for (const how of Object.keys(push)) {
    const ahead = transcript(24);
    ahead.wheel(-500); ahead.settle();
    ahead.el.scrollTop = 800;
    push[how](ahead.el, 400);
    ahead.scroll(); ahead.settle();
    assert.equal(ahead.follow.following, false, `${how}, told late`);
    assert.equal(ahead.el.scrollTop, 800);
  }
  // A push away from it never does, wherever the layout moves the view a moment later.
  const away = transcript();
  away.wheel(-40);
  away.settle();
  away.el.scrollHeight += 200;
  away.el.scrollTop = 1100;
  away.scroll();
  assert.equal(away.follow.following, false);
});

test('a finger lifted with the end still followed is reported before the view goes back to the end', () => {
  const el = Object.assign(new EventTarget(), { scrollTop: 0, scrollHeight: 1000, clientHeight: 100, closest: () => null });
  const exports = {};
  let timer;
  runInNewContext(js, { exports, window: new EventTarget(), Element: EventTarget, performance, setTimeout(fn) { timer = fn; return fn; }, clearTimeout() {}, requestAnimationFrame() { return 1; } });
  const rests = [];
  const follow = new exports.Follow(el, { repin: 1, onRest() { rests.push(el.scrollTop); } });
  follow.attach();
  assert.equal(el.scrollTop, 900);
  const touch = (type, touches) => el.dispatchEvent(Object.assign(new Event(type), { touches }));
  // A finger rests on the text while the reply grows: nothing moves under it.
  touch('touchstart', [{ clientY: 50 }]);
  el.scrollHeight = 1400;
  follow.stick();
  assert.equal(el.scrollTop, 900);
  assert.deepEqual(rests, []);
  // Lifted: whoever listens hears it with the view still where the finger left it, then the end is followed.
  touch('touchend', []);
  assert.deepEqual(rests, [900]);
  assert.equal(el.scrollTop, 1300);
  // A scroll of the reader's that leaves the end is not a rest.
  el.dispatchEvent(Object.assign(new Event('wheel'), { deltaX: 0, deltaY: -300 }));
  el.scrollTop = 1000;
  el.dispatchEvent(new Event('scroll'));
  timer?.();
  assert.equal(follow.following, false);
  assert.deepEqual(rests, [900]);
});

test('away from the end, a move that is nobody\'s gesture (the keyboard\'s focus, a find) is told; ours and a followed end are not', () => {
  const { follow, el, wheel, scroll, settle, moved } = transcript();
  el.scrollTop = 500; scroll();
  assert.equal(el.scrollTop, 900, 'following: put back');
  assert.equal(moved(), 0);
  wheel(-300); settle();
  assert.equal(follow.following, false);
  follow.scrollTo(400); scroll();
  assert.equal(moved(), 0, 'our own move');
  el.scrollTop = 700; scroll();
  assert.equal(moved(), 1);
  assert.equal(el.scrollTop, 700);
  assert.equal(follow.following, false);
});

test("a scroll made by a hand on a page in the chat is the reader's", () => {
  const { follow, el, scroll, settle, captured } = transcript(24);
  follow.hand();
  el.scrollTop = 700; scroll(); settle();
  assert.equal(follow.following, false);
  assert.equal(el.scrollTop, 700);
  assert.equal(captured(), 1);
});

test("a scroll that is told before the page's word is the reader's too, and one that never gets a word is nobody's", () => {
  const { follow, el, scroll, settle } = transcript(24);
  el.scrollTop = 700;
  scroll();
  assert.equal(el.scrollTop, 900, 'nobody said it was theirs');
  follow.hand();
  assert.equal(el.scrollTop, 700, 'the word came a moment later');
  scroll(); settle();
  assert.equal(follow.following, false);
  assert.equal(el.scrollTop, 700);
  follow.attach();
  follow.hand();
  assert.equal(el.scrollTop, 900, 'the next word brings nothing back');
  assert.equal(follow.following, true);
});

test('down to the end and straight up again: the turn is the reader\'s, also where only the browser saw it', () => {
  // More sideways than up, which is no scroll of the chat's for itself, or over a page.
  for (const turn of [({ el }) => el.dispatchEvent(Object.assign(new Event('wheel'), { deltaX: -200, deltaY: -100 })), ({ follow }) => follow.hand()]) {
    const t = transcript(24), { follow, el, wheel, scroll, settle } = t;
    wheel(100);
    turn(t);
    el.scrollTop = 800;
    scroll(); settle();
    assert.equal(follow.following, false);
    assert.equal(el.scrollTop, 800);
  }
});

test("a page's word alone holds nothing up", () => {
  const { follow, el, scroll } = transcript(24);
  follow.hand();
  el.scrollHeight += 300;
  follow.stick();
  assert.equal(el.scrollTop, 1200);
  scroll();
  assert.equal(follow.following, true);
  assert.equal(follow.gesturing, false);
});

test("a scroll over a page that more text overtakes is still the reader's", () => {
  const { follow, el, scroll, settle } = transcript(24);
  follow.hand();
  el.scrollTop = 895;
  el.scrollHeight += 300;
  follow.stick();
  assert.equal(el.scrollTop, 895, 'not put back under the hand');
  assert.equal(follow.following, true, 'five pixels do not leave the end');
  el.scrollTop = 700; scroll(); settle();
  assert.equal(follow.following, false);
  assert.equal(el.scrollTop, 700);
});
