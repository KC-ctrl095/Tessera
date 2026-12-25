import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// Run the board script itself. Use a fixed 7 px font here and check real text
// boxes in the comparison frame in e2e/inline-visuals.mjs.
const script = readFileSync(new URL('../../../../assets/board-lib/chart.js', import.meta.url), 'utf8');
function element(tag) {
  return {
    tag, children: [], attrs: {}, textContent: '', style: { setProperty() {} },
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(child) { this.children.push(child); },
    insertBefore(child, next) { const i = this.children.indexOf(next); this.children.splice(i < 0 ? this.children.length : i, 0, child); },
    addEventListener() {},
    getContext() { return { measureText(s) { return { width: 7 * s.length * parseFloat(/([\d.]+)px/.exec(this.font)[1]) / 13 }; } }; },
  };
}
const window = {};
let text = ''; // the text size the app hands over
runInNewContext(script, {
  window, getComputedStyle: () => ({ getPropertyValue: (name) => (name === '--tessera-fs' ? text : ''), fontWeight: '400', fontFamily: 'monospace' }),
  document: { addEventListener() {}, getElementById: () => null, head: element('head'), createElement: element, createElementNS: (_, tag) => element(tag) },
});
function draw(type, labels, width = 290) {
  const root = element('div');
  root.clientWidth = width + 24 + 12; // ticks through 10 on the left, right margin
  window.chart(root, { type, labels, max: 10, series: labels.map(() => 8) });
  const svg = root.children.find(e => e.tag === 'svg');
  const hit = svg.children.at(-1);
  if (type !== 'hbar' && !text) assert.equal(hit.attrs.width, width);
  return svg.children.filter(e => e.tag === 'text');
}
const lines = t => [t.textContent, ...t.children.filter(c => c.tag === 'tspan').map(c => c.textContent)].map(s => s.trim()).filter(Boolean);
const names = ['Battery', 'Screen', 'Quiet turns', 'Price'];

test('a 290 px plot names all four categories and wraps only Quiet turns', () => {
  for (const type of ['bar', 'line', 'area']) {
    const ticks = draw(type, names);
    assert.deepEqual(ticks.map(t => lines(t).join(' ')), names, type);
    assert.deepEqual(ticks.map(lines), [['Battery'], ['Screen'], ['Quiet', 'turns'], ['Price']]);
    assert.deepEqual(draw(type, names, 600).map(lines), names.map(s => [s]));
  }
});

test('six categories keep their places and a shortened label keeps its full title', () => {
  const labels = ['A', 'B', 'Oversized', 'D', 'E', 'F'];
  const ticks = draw('bar', labels);
  assert.equal(ticks.length, 6);
  assert.match(lines(ticks[2])[0], /^O.+…$/);
  assert.equal(ticks[2].children.find(c => c.tag === 'title')?.textContent, labels[2]);
  assert.deepEqual(draw('hbar', labels).map(lines), labels.map(s => [s]));
});

test('on a denser axis a long name wraps before any neighbours are skipped', () => {
  const labels = ['Mon', 'Tue', 'Wed', 'Quiet turns', 'Fri', 'Sat', 'Sun'];
  assert.deepEqual(draw('line', labels).map(t => lines(t).join(' ')), labels);
  const crowded = draw('line', Array(10).fill('August'));
  assert.ok(crowded.length > 1 && crowded.length < 10);
  assert.ok(crowded.every((t, i) => !i || t.attrs.x - crowded[i - 1].attrs.x >= 6 * 7));
});

test('names that collide leave out every second one, and larger letters take their room', () => {
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], shown = (width) => draw('bar', days, width).map(t => t.textContent);
  assert.deepEqual(shown(200), days);
  assert.deepEqual(shown(165), ['Mon', 'Wed', 'Fri', 'Sun']);
  text = '22px';
  assert.deepEqual(shown(300), days);
  assert.deepEqual(shown(200), ['Mon', 'Wed', 'Fri', 'Sun']);
  // A ranking keeps its names on their line, cut where the column ends.
  const [long] = draw('hbar', ['Beans and peas from the garden', 'Herbs'], 260);
  assert.match(long.textContent, /^Beans.+…$/);
  text = '';
});
