// A .csv file as rows (src/lib/csv.ts).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/csv.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext } }).outputText;
const { csvRows, hasHead, numberColumns, sortRows, widest } = await import("data:text/javascript," + encodeURIComponent(js));

test("cells with commas, quotes and line breaks stay one cell", () => {
  assert.deepEqual(csvRows('name,price\r\n"Tomato, red",3.20\r\n"The ""big"" one\nfrom Kim",4\r\n', 50), {
    rows: [["name", "price"], ["Tomato, red", "3.20"], ['The "big" one\nfrom Kim', "4"]], more: false,
  });
});

test("the sign between the cells is found out", () => {
  assert.deepEqual(csvRows("a;b;c\n1,5;2;3", 50).rows, [["a", "b", "c"], ["1,5", "2", "3"]]);
  assert.deepEqual(csvRows("a\tb\n1\t2", 50).rows, [["a", "b"], ["1", "2"]]);
  assert.deepEqual(csvRows('"x, y, z";2', 50).rows, [["x, y, z", "2"]]);
  assert.deepEqual(csvRows("just one\ncolumn", 50).rows, [["just one"], ["column"]]);
});

test("empty cells keep their place, empty lines don't count", () => {
  assert.deepEqual(csvRows("a,,c\n\n,,\nx,y,", 50).rows, [["a", "", "c"], ["", "", ""], ["x", "y", ""]]);
  assert.deepEqual(csvRows("", 50), { rows: [], more: false });
  assert.deepEqual(csvRows("\ufeffid,name\n1,Kim", 50).rows[0], ["id", "name"]);
  assert.deepEqual(csvRows('open,"never closed\nx,1', 50).rows, [["open", "never closed\nx,1"]]);
});

test("a long file gives its first rows and says that there are more", () => {
  const text = Array.from({ length: 1000 }, (_, i) => `${i},x`).join("\n");
  const first = csvRows(text, 200);
  assert.equal(first.rows.length, 200);
  assert.equal(first.more, true);
  assert.equal(csvRows(text, 1000).more, false);
  assert.equal(csvRows(text + "\n\n", 1000).more, false);
});

test("names on top, numbers on the right", () => {
  const rows = csvRows("seed,packs,price,note\nTomato,12,$3.20,early\nKale,4,1.10,\nLeek,,2,2027 only", 50).rows;
  assert.equal(hasHead(rows), true);
  assert.deepEqual(numberColumns(rows.slice(1)), [false, true, true, false]);
  assert.equal(hasHead([["1", "2"], ["3", "4"]]), false);
  assert.equal(hasHead([["only", "one row"]]), false);
});

test("sorted by a column: numbers and days by what they are, words as in a dictionary, empty cells last", () => {
  const by = (cells, down = false) => sortRows(cells.map((c, i) => [c, String(i)]), 0, down).map((r) => r[0]);
  assert.deepEqual(by(["$1,234.50", "$9.99", "($12)", "$200"]), ["($12)", "$9.99", "$200", "$1,234.50"]);
  assert.deepEqual(by(["1.234,56 €", "7,20 €", "80 €"]), ["7,20 €", "80 €", "1.234,56 €"]);
  assert.deepEqual(by(["3.62", "", "10", "-4"], true), ["10", "3.62", "-4", ""]);
  assert.deepEqual(by(["12/23/2026", "1/4/2027", "12/3/2026"]), ["12/3/2026", "12/23/2026", "1/4/2027"]);
  assert.deepEqual(by(["23.12.2026", "04.01.2027", "03.12.2026"]), ["03.12.2026", "23.12.2026", "04.01.2027"]);
  assert.deepEqual(by(["23/12/2026", "4/1/2027"]), ["23/12/2026", "4/1/2027"]);
  assert.deepEqual(by(["2027-01-04", "2026-12-23"]), ["2026-12-23", "2027-01-04"]);
  assert.deepEqual(by(["Bed 10", "bed 2", "Älteres", "Zucchini", "apple"]), ["Älteres", "apple", "Bed 10", "bed 2", "Zucchini"].sort(new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare));
  assert.equal(by(["Bed 10", "bed 2"])[0], "bed 2");
});

test("equal cells keep the file's order, up and down", () => {
  const rows = [["Kim", "3.0"], ["Ada", "3.00"], ["Lee", "1"], ["Bo", "3"]];
  assert.deepEqual(sortRows(rows, 1, false).map((r) => r[0]), ["Lee", "Kim", "Ada", "Bo"]);
  assert.deepEqual(sortRows(rows, 1, true).map((r) => r[0]), ["Kim", "Ada", "Bo", "Lee"]);
  assert.deepEqual(rows[0], ["Kim", "3.0"]);
});

test("a long cell is no number, and is seen to be none at once", () => {
  const cell = `+${" ".repeat(60_000)}1x`, rows = [["One", cell], ["Two", "3"]], t0 = performance.now();
  assert.deepEqual(numberColumns(rows), [false, false]);
  assert.equal(hasHead([["Name", cell], ["a", "b"]]), true);
  assert.equal(sortRows(rows, 1, false).length, 2);
  assert.ok(performance.now() - t0 < 500, `${Math.round(performance.now() - t0)} ms`);
  assert.deepEqual(numberColumns([["-$ 1,234,567,890.12"]]), [true]);
});

test("very many rows, and one that is very wide", () => {
  const rows = Array.from({ length: 200_000 }, () => ["a", "1"]);
  assert.deepEqual(numberColumns(rows), [false, true]);
  rows[7] = Array(5000).fill("1");
  assert.equal(widest(rows), 5000);
  assert.equal(numberColumns(rows, 200).length, 200);
});
