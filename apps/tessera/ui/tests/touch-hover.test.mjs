// Hover styles only where something can hover (build/touch-hover.mjs): on a phone they stayed on whatever was tapped last.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { guardHover, touchHover } from "../build/touch-hover.mjs";

const flat = (s) => s.replace(/\s+/g, " ").trim();
const is = (css, want) => assert.equal(flat(guardHover(css)), flat(want));

test("a hover rule counts only with a mouse", () => {
  is(".a:hover { color: red; }", "@media (hover: hover) { .a:hover { color: red; } }");
  is(".a { b: c } .a:hover .b, .c:hover { d: e }", ".a { b: c } @media (hover: hover) { .a:hover .b, .c:hover { d: e } }");
});
test("the rest of a mixed rule stays for everyone, in the same place", () => {
  is(".a:hover, .a:focus-visible, .a.on { x: y }", ".a:focus-visible, .a.on { x: y } @media (hover: hover) { .a:hover { x: y } }");
  is(".a:is(:hover, [aria-expanded=\"true\"], :focus) i { x: y }", ".a:is([aria-expanded=\"true\"], :focus) i { x: y } @media (hover: hover) { .a:is(:hover) i { x: y } }");
  is(".a:is(.b, .c):hover { x: y }", "@media (hover: hover) { .a:is(.b, .c):hover { x: y } }");
  is(".p:hover .a:is(:hover, .on) { x: y }", "@media (hover: hover) { .p:hover .a:is(:hover) { x: y } }".replace(":is(:hover)", ":is(:hover)"));
});
test("what isn't hovered is what a phone shows", () => {
  is(".a:not(:hover) { x: y }", ".a:not(:hover) { x: y }");
  is(".a:hover:not(:disabled) { x: y }", "@media (hover: hover) { .a:hover:not(:disabled) { x: y } }");
});
test("inside other blocks too, and left alone where the sheet decides itself", () => {
  is("@media (min-width: 1px) { .a:hover { x: y } .b { x: y } }", "@media (min-width: 1px) { @media (hover: hover) { .a:hover { x: y } } .b { x: y } }");
  is("@container pane (max-width: 1px) { .a:hover { x: y } }", "@container pane (max-width: 1px) { @media (hover: hover) { .a:hover { x: y } } }");
  for (const own of ["@media (hover: hover) { .a:hover { x: y } }", "@media (hover: none) { .a:hover { x: y } }", "@media (hover: hover) and (pointer: fine) { .a:hover { x: y } }"]) is(own, own);
});
test("comments, strings and braces in odd places don't confuse it", () => {
  const css = `/* .x:hover { */ .a::after { content: ":hover {"; } .b[title="a,b:hover"]:focus { x: y } @import "x:hover.css"; @keyframes k { from { x: y } }`;
  is(css, css);
  is("/* why */\n.a:hover { x: y }", "@media (hover: hover) { .a:hover { x: y } }");
});
test("the app's own sheets come through whole", () => {
  const dir = new URL("../src/styles/", import.meta.url);
  const count = (s, c) => s.split(c).length - 1;
  let rules = 0;
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".css"))) {
    const css = readFileSync(new URL(f, dir), "utf8"), out = guardHover(css);
    assert.equal(count(out, "{"), count(out, "}"), `${f}: braces`);
    assert.equal(guardHover(out).length, out.length, `${f}: twice is the same as once`);
    rules += count(out, "@media (hover: hover) {") - count(css, "@media (hover: hover) {");
    // Nothing gets lost: every declaration block is still there.
    for (const [, body] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/:hover[^{}]*\{([^{}]*)\}/g)) assert.ok(out.includes(body), `${f}: ${body}`);
  }
  assert.ok(rules > 150, `${rules} rules`);
});
test("only style sheets are touched", () => {
  const t = touchHover().transform;
  assert.equal(t(".a:hover{}", "/x/src/lib/a.ts"), null);
  assert.equal(t(".a{}", "/x/src/styles/a.css"), null);
  assert.match(t(".a:hover{}", "/x/src/styles/a.css").code, /hover: hover/);
});
