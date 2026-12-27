// The browser keeps one list for all rules with :has(): what may look different when one of them comes true. A single
// rule that ends without a class, an attribute or a tag (`.a:has(.b) > :first-child`) puts everything on that list, and
// then each :has() anywhere that may have changed, the list of chats opening for one, styles the whole app anew.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

/** `text` cut at the characters in `at`, but not inside brackets. */
function cut(text, at) {
  const out = [''];
  let deep = 0;
  for (const c of text) {
    if (c === '(' || c === '[') deep++;
    if (!deep && at.includes(c)) out.push('');
    else out[out.length - 1] += c;
    if (c === ')' || c === ']') deep--;
  }
  return out.map((s) => s.trim()).filter(Boolean);
}
/** The part without what says only what it is not, or where it stands. */
const named = (part) => cut(part.replace(/::[\w-]+/g, ''), ':').filter((p, i) => /^(is|where)\(/.test(p) || (i === 0 && !part.startsWith(':'))).join('');
/** The rules of `css` that end so after a :has(). */
function loose(css) {
  const found = [];
  for (const [, head] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{/g)) {
    if (!head.includes(':has(') || head.trim().startsWith('@')) continue;
    for (const rule of cut(head, ',')) {
      const parts = cut(rule, ' >+~\n\t');
      if (parts.slice(0, -1).some((p) => p.includes(':has(')) && !/[.#[]|^[a-z]/i.test(named(parts.at(-1)).replace(/^(is|where)\(/, ''))) found.push(rule);
    }
  }
  return found;
}

/** What stands around every chat: the page, the app, its tiles. */
const AROUND = /^(:root|html|body|#root|\.(app|main|workspace|pane|pane-body|chat|transcript(-wrap)?))(?![\w-])/;
/** The rules of `css` in which one of those looks for something deeper in itself than its own children. */
function deep(css) {
  const found = [];
  for (const [, head] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{/g)) {
    if (head.trim().startsWith('@')) continue;
    for (const rule of cut(head, ',')) {
      const looks = (part) => [...part.matchAll(/:has\(/g)].some(({ index }) => {
        let deep = 0, end = index + 4;
        do { if (part[end] === '(') deep++; if (part[end] === ')') deep--; } while (deep && ++end < part.length);
        return cut(part.slice(index + 5, end), ',').some((arg) => !/^>/.test(arg) || cut(arg, ' >+~\n\t').length > 1);
      });
      if (cut(rule, ' >+~\n\t').some((part) => AROUND.test(part) && looks(part))) found.push(rule);
    }
  }
  return found;
}

test('a loose ending after a :has() is seen, a named one is not', () => {
  assert.deepEqual(loose('.a:has(.b) > :first-child, .a:has(.b) *, .a:has(.b) .c:not(.d) > :not(.e) { top: 0 }').length, 3);
  assert.deepEqual(loose('/* .a:has(b) * {} */ .a:has(> .b, .c) .d:not(.e), .a:has(.b) td, .a:has(.b) > :is(.c, .d):hover, .a:has(.b) [data-x] { top: 0 } .a > :first-child, .a:has(* > .b) { top: 0 }'), []);
});
test('no style of the app ends in anything after a :has()', () => {
  const dir = new URL('../src/styles/', import.meta.url), files = fs.readdirSync(dir).filter((f) => f.endsWith('.css'));
  assert.ok(files.length > 20);
  assert.deepEqual(files.flatMap((f) => loose(fs.readFileSync(new URL(f, dir), 'utf8')).map((r) => `${f}: ${r}`)), []);
});
// Such a rule makes the browser follow everything inside: each word of an answer then styles all that any rule names
// after a :has(), in every chat on the page (`td`, `button`), as often as words arrive.
test('what stands around the chats never looks for something deep inside itself', () => {
  assert.equal(deep('.app:has(.toasts .newest) .slot, .main.x:has(.y) > .z, .a .main:has(> .b, > .c .d) { top: 0 } @media (x) { :root:has(.y) { top: 0 } }').length, 4);
  assert.deepEqual(deep('.main:has(> .topbar) > .edge, .app .menu:has(.x) .y, .topbar:has(> .slot.on) > .z, .pane-head:not(:has(.menu)) .y { top: 0 } /* .app:has(.x) {} */'), []);
  const dir = new URL('../src/styles/', import.meta.url), files = fs.readdirSync(dir).filter((f) => f.endsWith('.css'));
  assert.deepEqual(files.flatMap((f) => deep(fs.readFileSync(new URL(f, dir), 'utf8')).map((r) => `${f}: ${r}`)), []);
});

/** Without what stands in brackets: what the part says itself. */
const itself = (part) => { while (/\([^()]*\)/.test(part)) part = part.replace(/\([^()]*\)/g, ''); return part; };
/** `rule` and the rules inside its brackets: `.a:is(.b, c + d)` → itself, `.b`, `c + d`. */
const inside = (rule) => [rule, ...[...rule.matchAll(/:(?:is|where|not|has)\(/g)].flatMap(({ index, 0: { length } }) => {
  let deep = 1, end = index + length;
  while (deep) deep += { '(': 1, ')': -1 }[rule[end++]] ?? 0;
  return cut(rule.slice(index + length, end - 1), ',');
})];
/** The rules of `css` in which what stands before a `+` or `~` has no class, id or attribute of its own. */
function nameless(css) {
  const found = [];
  for (const [, head] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{/g)) {
    if (head.trim().startsWith('@')) continue;
    const bare = (rule) => cut(rule, '+~').slice(0, -1).some((side) => !/[.#[]/.test(itself(cut(side, ' >\n\t').at(-1))));
    for (const rule of cut(head, ',')) if (inside(rule).some(bare)) found.push(rule);
  }
  return found;
}
// The browser can't tell whom such a rule is about: it tries it for every element that comes or goes anywhere, by
// styling all that any of these rules could mean, everything for a `* + *`, in the whole of what the element stands in.
// Going up through a long chat, each row that came styled all others anew (a page took over a second on a slow phone).
// "Every one but the first" is `:not(:first-child)`.
test('no style begins at something nameless beside it', () => {
  assert.deepEqual(nameless('.a > * + *, .a > b + .c, .a > :is(.b, .c) + .d, .a b:not(.c) ~ i, .a + b + .c, .a > :is(b, b + i), .a:not(.b:has(> b ~ i)) { top: 0 } @media (x) { li + li { top: 0 } }'),
    ['.a > * + *', '.a > b + .c', '.a > :is(.b, .c) + .d', '.a b:not(.c) ~ i', '.a + b + .c', '.a > :is(b, b + i)', '.a:not(.b:has(> b ~ i))', 'li + li']);
  assert.deepEqual(nameless('/* li + li {} */ .a + *, .a > b.c + d, [data-x]:is(b) ~ i, #a:not(.b) + .c, .a > :not(:first-child), .a:nth-child(n + 5) b, .a > .b:not(.c:is(d)) + e, .a:has(+ .b), .a:has(.b ~ c, > d) > :is(b, .c + d) { top: calc(1px + 2px) }'), []);
  const dir = new URL('../src/styles/', import.meta.url), files = fs.readdirSync(dir).filter((f) => f.endsWith('.css'));
  assert.deepEqual(files.flatMap((f) => nameless(fs.readFileSync(new URL(f, dir), 'utf8')).map((r) => `${f}: ${r}`)), []);
});
