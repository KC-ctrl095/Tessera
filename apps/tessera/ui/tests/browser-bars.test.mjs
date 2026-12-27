import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/browserBars.ts", import.meta.url), "utf8");
const { fixedRows, StableBars } = await import(`data:text/javascript,${encodeURIComponent(ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }))}`);
const width = 16;
const strip = (rows) => new Uint8ClampedArray(rows.flatMap(row => Array.from({ length: width }, (_, i) => {
  const v = typeof row === "function" ? row(i) : row;
  return [v, v, v, 255];
}).flat()));
const detail = (i) => i % 2 ? 45 : 204;

test("a fixed bar includes a flat row between identical rows of detail", () => {
  const a = strip([detail, detail, 55, detail, detail, 85, 85, 85]);
  const b = strip([detail, detail, 55, detail, detail, 25, 25, 25]);
  assert.equal(fixedRows(a, b, width), 5);
  const lower = tail => strip([tail, tail, tail, detail, detail, 55, detail, detail]);
  assert.equal(fixedRows(lower(85), lower(25), width, true), 5);
});

test("a plain margin or an unchanged strip is not a bar", () => {
  assert.equal(fixedRows(strip([85, 85, 85, 85, 255]), strip([85, 85, 85, 85, 45]), width), 0);
  const same = strip([detail, detail, detail, 40, 40]);
  assert.equal(fixedRows(same, same, width), 0);
});

test("a changing clock at the outer edge does not hide stable header detail", () => {
  const a = strip([detail, detail, 55, detail, detail, detail, detail, 85, 85]);
  const b = strip([55, 55, 55, detail, detail, detail, detail, 25, 25]);
  assert.equal(fixedRows(a, b, width), 7);
});

test("the bar needs three agreeing pairs and survives one noisy pair", () => {
  const bars = new StableBars();
  assert.deepEqual(bars.update(28, 0), { top: 0, bottom: 0 });
  assert.deepEqual(bars.update(26, 16), { top: 0, bottom: 0 });
  assert.deepEqual(bars.update(28, 16), { top: 26, bottom: 0 });
  assert.deepEqual(bars.update(28, 16), { top: 28, bottom: 16 });
  assert.deepEqual(bars.update(0, 26), { top: 28, bottom: 16 });
  assert.deepEqual(bars.update(0, 26), { top: 0, bottom: 0 });
});
