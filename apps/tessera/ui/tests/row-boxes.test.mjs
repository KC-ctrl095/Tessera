// The boxes that earlier pages of a chat stand in (RowBoxes in src/lib/transcript.ts): with them, what is on the screen
// costs the same however much of a chat was opened.
import assert from 'node:assert/strict';
import test from 'node:test';
import { transcript } from './fixtures/transcript.mjs';

/** `n` turns that end at `to`: what was asked, the turn's line, the answer, the row under it. */
const turns = (n, to) => Array.from({ length: n }, (_, i) => to - n + i).flatMap((t) => ['user', 'foldrow', 'text', 'turn'].map((k) => ({ k, key: `${k}:${t}` })));
const drawn = ({ boxes, rows, rest }) => [...boxes.map((b) => rows.get(b)), rest];

test('a chat opens without boxes, and what comes from then on is in none', () => {
  const boxes = new transcript.RowBoxes(), first = turns(15, 100);
  assert.deepEqual(boxes.split([]).rest, []);
  assert.deepEqual(boxes.split(first), { boxes: [], rows: new Map([[0, first]]), rest: first });
  const more = [...first, ...turns(40, 140)];
  assert.deepEqual(drawn(boxes.split(more)), [more]);
});

test('every page of earlier messages gets a box that ends with a question, and the others stay as they were', () => {
  const boxes = new transcript.RowBoxes();
  let rows = turns(15, 100), was = boxes.split(rows);
  for (let page = 1; page <= 30; page++) {
    // A page begins and ends anywhere in a turn.
    const all = turns(15 + 15 * page, 100), next = [...all.slice(page % 4, all.length - rows.length), ...rows], now = boxes.split(next);
    assert.deepEqual(drawn(now).flat(), next, 'nothing is lost or moved');
    for (const box of now.boxes) assert.equal(now.rows.get(box).at(-1).k, 'user');
    assert.ok(now.boxes.length >= page && now.boxes.length < 1.5 * page + 1, `${now.boxes.length} boxes for ${page} pages`);
    assert.deepEqual(now.boxes.slice(now.boxes.length - was.boxes.length), was.boxes);
    // Only the box over which the page came in takes what is left of a turn under the page's last question.
    for (const box of was.boxes.slice(1)) assert.equal(now.rows.get(box), was.rows.get(box), 'the very same list');
    if (page > 1) assert.equal(now.rest, was.rest);
    assert.ok(now.rest.length < 70);
    [rows, was] = [next, now];
  }
});

test('a jump far back opens many pages at once, each in a box of its own', () => {
  const boxes = new transcript.RowBoxes(), first = turns(15, 1000);
  boxes.split(first);
  const now = boxes.split([...turns(500, 985), ...first]);
  assert.ok(now.boxes.length > 25);
  for (const box of now.boxes) assert.ok(now.rows.get(box).length < 70);
});

test('a row never changes its box, whatever comes and goes around it', () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
  const boxes = new transcript.RowBoxes(), home = new Map();
  let rows = turns(15, 5000), back = 4985, id = 0;
  for (let step = 0; step < 400; step++) {
    const at = random(rows.length || 1);
    if (step % 7 === 0) rows = [...turns(8 + random(20), back), ...rows], back -= 28;
    else if (step % 3 === 0) rows = rows.toSpliced(at, random(6));
    else rows = rows.toSpliced(at, 0, ...Array.from({ length: 1 + random(5) }, () => ({ k: random(3) ? 'text' : 'user', key: `new:${id++}` })));
    const now = boxes.split(rows);
    assert.deepEqual(drawn(now).flat(), rows);
    for (const [box, all] of now.rows) for (const r of all) {
      assert.equal(home.get(r) ?? box, box);
      home.set(r, box);
    }
  }
});
