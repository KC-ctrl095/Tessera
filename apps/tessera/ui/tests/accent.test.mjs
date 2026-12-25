// No accent to choose in Appearance passes for the colour of errors and of what waits for the person (--err, --warn):
// with Clay as it was, a link looked like a warning.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const materials = [...read("../src/lib/prefs.ts").matchAll(/name: "(\w+)", note: "[^"]*", dark: "(#\w{6})", light: "(#\w{6})"/g)]
  .map(([, name, dark, light]) => ({ name, dark, light }));

/** What a token stands for in a theme: a colour, or the r, g, b beside it. */
function token(name, theme) {
  const css = read("../src/styles/tokens.css"), light = css.indexOf('[data-theme="light"]');
  const of = (part) => part.match(new RegExp(`--${name}-rgb: (\\d+), (\\d+), (\\d+)`))?.slice(1).map(Number);
  return (theme === "light" && of(css.slice(light))) || of(css.slice(0, light));
}
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function lab(c) {
  const [r, g, b] = c.map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const f = (t) => t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116;
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047), y = f(0.2126 * r + 0.7152 * g + 0.0722 * b), z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
/** How far apart two colours look (CIEDE2000): under 2 nobody sees it, over 10 at a glance. */
function apart(one, two) {
  const [l1, a1, b1] = lab(one), [l2, a2, b2] = lab(two), rad = Math.PI / 180;
  const g = 0.5 * (1 - Math.sqrt(((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2) ** 7 / (((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2) ** 7 + 25 ** 7)));
  const p1 = a1 * (1 + g), p2 = a2 * (1 + g), c1 = Math.hypot(p1, b1), c2 = Math.hypot(p2, b2);
  const hue = (b, a) => (Math.atan2(b, a) / rad + 360) % 360;
  const h1 = hue(b1, p1), h2 = hue(b2, p2);
  let dh = h2 - h1;
  if (Math.abs(dh) > 180) dh -= 360 * Math.sign(dh);
  const dH = 2 * Math.sqrt(c1 * c2) * Math.sin(dh / 2 * rad), l = (l1 + l2) / 2, c = (c1 + c2) / 2;
  const h = Math.abs(h1 - h2) > 180 ? (h1 + h2 + 360) / 2 : (h1 + h2) / 2;
  const t = 1 - 0.17 * Math.cos((h - 30) * rad) + 0.24 * Math.cos(2 * h * rad) + 0.32 * Math.cos((3 * h + 6) * rad) - 0.2 * Math.cos((4 * h - 63) * rad);
  const sl = 1 + 0.015 * (l - 50) ** 2 / Math.sqrt(20 + (l - 50) ** 2), sc = 1 + 0.045 * c, sh = 1 + 0.015 * c * t;
  const turn = -Math.sin(60 * Math.exp(-(((h - 275) / 25) ** 2)) * rad) * 2 * Math.sqrt(c ** 7 / (c ** 7 + 25 ** 7));
  return Math.sqrt(((l2 - l1) / sl) ** 2 + ((c2 - c1) / sc) ** 2 + (dH / sh) ** 2 + turn * (c2 - c1) / sc * dH / sh);
}

test("by this measure black and white are 100 apart, and a colour is nothing away from itself", () => {
  assert.ok(Math.abs(apart([0, 0, 0], [255, 255, 255]) - 100) < 0.01);
  assert.equal(apart([240, 124, 89], [240, 124, 89]), 0);
});

test("every accent is told from an error and from what waits at a glance", () => {
  assert.equal(materials.length, 6);
  for (const m of materials) for (const theme of ["dark", "light"]) for (const name of ["err", "warn"]) {
    const d = apart(rgb(m[theme]), token(name, theme));
    assert.ok(d >= 12, `${m.name} ${m[theme]} is ${d.toFixed(1)} away from --${name} in ${theme}`);
  }
});
