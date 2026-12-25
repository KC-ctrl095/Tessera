// A stray "}" in a stylesheet is not an error to a browser: it silently drops the rule after it
// (that is how the composer's Send button once lost its size and colour). Every sheet must balance.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const dir = new URL("../src/styles/", import.meta.url);

test("every stylesheet opens and closes the same number of blocks", () => {
  const sheets = fs.readdirSync(dir).filter((f) => f.endsWith(".css"));
  assert.ok(sheets.length > 20, "the stylesheets were found");
  for (const name of sheets) {
    const text = fs.readFileSync(new URL(name, dir), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, "");
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth < 0) assert.fail(`${name}: a "}" too many near line ${text.slice(0, i).split("\n").length} (comments removed)`);
    }
    assert.equal(depth, 0, `${name}: ${depth} block(s) never closed`);
  }
});
