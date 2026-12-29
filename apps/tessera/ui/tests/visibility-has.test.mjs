import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

// Whether a figure, the prose after it or a footer is shown, and how much room
// it takes, is state the app sets from script (classes and attributes). A
// relational :has() selector must not decide it: an engine without :has() would
// show provisional layouts, and the selector is re-matched over a subtree that
// changes with every streamed word. :has() stays for optional decoration.
const styles = new URL('../src/styles/', import.meta.url);
const files = readdirSync(styles).filter((f) => /^(visuals|markdown|answer-[\w-]+|full-view|boards|webview)\.css$/.test(f));
const deciding = /(^|;|\s)(visibility|display|height|min-height|max-height|overflow|position|inset|content-visibility)\s*:/;

function rules(css) {
  const out = [];
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) out.push({ selector: m[1].trim(), body: m[2] });
  return out;
}

test('the inline result styles are found', () => {
  for (const f of ['visuals.css', 'markdown.css', 'full-view.css']) assert.ok(files.includes(f), f);
});

test('no :has() rule decides visibility or the size of a figure, its prose or its footer', () => {
  const bad = [];
  for (const f of files) {
    for (const r of rules(readFileSync(new URL(f, styles), 'utf8'))) {
      if (r.selector.includes(':has(') && deciding.test(r.body)) bad.push(`${f}: ${r.selector.replace(/\s+/g, ' ')}`);
    }
  }
  assert.deepEqual(bad, []);
});
