import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Inline results on narrow screens and under a finger. The compact layout a
// phone needs must not rest only on container queries (an engine that ignores
// them would give a folded phone the roomy layout), queries use the plain
// min-width / max-width form, and what a finger presses gets 44 px.
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const mine = ['visuals.css', 'markdown.css', 'answer-visual.css', 'answer-calc.css', 'answer-diagram.css', 'answer-status.css', 'full-view.css'];
const css = Object.fromEntries(mine.map((f) => [f, read(`../src/styles/${f}`)]));
const inline = read('../../../../assets/board-lib/inline.css');

test('queries use min-width / max-width, not the newer range syntax', () => {
  const ranged = [];
  for (const [f, s] of [...Object.entries(css), ['inline.css', inline]]) {
    for (const m of s.matchAll(/@(media|container)[^{]*\((width|height)\s*[<>]/g)) ranged.push(`${f}: ${m[0]}`);
  }
  assert.deepEqual(ranged, []);
});

test('a phone hides the page card\'s long label without container queries', () => {
  assert.match(css['visuals.css'], /@media \(max-width: 400px\)\s*\{\s*\.inline-web-go-text \{ display: none; \}/);
});

test('a phone wraps the enlarged page\'s bar without container queries', () => {
  assert.match(css['visuals.css'], /@media \(max-width: 539\.98px\)\s*\{\s*\.inline-full \.wv-bar \{ flex-wrap: wrap;/);
});

test('touch targets of inline results are 44 px', () => {
  const coarse = (s) => [...s.matchAll(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
  assert.match(coarse(css['visuals.css']), /button\.inline-web-thumb \{[^}]*height: 44px/);
  assert.match(css['visuals.css'], /\[data-touch\] button\.inline-web-thumb \{[^}]*height: 44px/);
  assert.match(coarse(inline), /\.t-pager button[^{]*\{ min-height: 44px; \}/);
  // The calculator's choices, fields and slider: a finger's 44 px, and a short screen tightens none of them.
  assert.match(coarse(css['answer-calc.css']), /--calc-target: 44px; --calc-cell: 44px;/);
  assert.match(css['answer-calc.css'], /\[data-touch\] \.answer-visual\.answer-calc \{ --calc-target: 44px; --calc-cell: 44px; \}/);
  const short = css['answer-calc.css'].slice(css['answer-calc.css'].indexOf('@media (max-height: 800px)'));
  assert.doesNotMatch(short, /\.calc-(segments span|slider input|field input|toggle)[^{]*\{[^}]*height/);
});
