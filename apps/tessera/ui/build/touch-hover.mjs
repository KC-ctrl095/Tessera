// Phones and tablets keep `:hover` on whatever was tapped last, so a tapped button stayed grey until the next tap
// somewhere else. Every rule for a hovered thing therefore only counts where something can hover: the build wraps it in
// `@media (hover: hover)`, and the sources stay plain CSS. Selectors without `:hover` in the same rule stay as they are,
// and so do rules that say for themselves what a screen without a mouse gets.

/** One step past a comment, a string or a bracketed part starting at `i`; `i` when there is none. */
const skip = (css, i) => {
  if (css.startsWith("/*", i)) { const e = css.indexOf("*/", i + 2); return e < 0 ? css.length : e + 2; }
  const q = css[i];
  if (q === '"' || q === "'") {
    for (let k = i + 1; k < css.length; k++) { if (css[k] === "\\") k++; else if (css[k] === q) return k + 1; }
    return css.length;
  }
  if (q === "(" || q === "[") {
    const close = q === "(" ? ")" : "]";
    for (let k = i + 1; k < css.length;) { if (css[k] === close) return k + 1; const n = skip(css, k); k = n > k ? n : k + 1; }
    return css.length;
  }
  return i;
};
/** Where the block that opens at `i` ends (past its `}`). */
const blockEnd = (css, i) => {
  let depth = 0;
  for (let k = i; k < css.length;) {
    const n = skip(css, k);
    if (n > k) { k = n; continue; }
    if (css[k] === "{") depth++;
    else if (css[k] === "}" && !--depth) return k + 1;
    k++;
  }
  return css.length;
};
const selectors = (text) => {
  const out = [];
  let from = 0;
  for (let k = 0; k < text.length;) {
    const n = skip(text, k);
    if (n > k) { k = n; continue; }
    if (text[k] === ",") { out.push(text.slice(from, k)); from = k + 1; }
    k++;
  }
  out.push(text.slice(from));
  return out;
};
const bare = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");
/** What isn't hovered (`:not(:hover)`) is no hover rule: it is what a touch screen always shows. */
const hovered = (s) => {
  let t = bare(s).replace(/"[^"]*"|'[^']*'/g, "");
  for (let i; (i = t.indexOf(":not(")) >= 0;) t = t.slice(0, i) + t.slice(skip(t, i + 4));
  return t.includes(":hover");
};
/** A selector apart: what counts without hovering, and what needs it. `.a:is(:hover, :focus)` has both. */
const apart = (s) => {
  if (!hovered(s)) return [s, null];
  for (let at = 0, m; (m = /:(?:is|where)\(/.exec(s.slice(at)));) {
    const open = at + m.index + m[0].length - 1, end = skip(s, open);
    const args = selectors(s.slice(open + 1, end - 1)), yes = args.filter(hovered), no = args.filter((a) => !hovered(a));
    const having = (list) => s.slice(0, open + 1) + list.join(",").trim() + s.slice(end - 1);
    if (yes.length && no.length) return [apart(having(no))[0], having(yes)];
    at = open + 1;
  }
  return [null, s];
};

export function guardHover(css) {
  let out = "";
  for (let i = 0, from = 0; i < css.length;) {
    const n = skip(css, i);
    if (n > i) { i = n; continue; }
    if (css[i] === ";" || css[i] === "}") { out += css.slice(from, ++i); from = i; continue; }
    if (css[i] !== "{") { if (++i >= css.length) out += css.slice(from); continue; }
    const head = css.slice(from, i), end = blockEnd(css, i), block = css.slice(i, end), name = bare(head).trim();
    if (name.startsWith("@")) {
      const inside = /^@(media|container|supports|layer)\b/.test(name) && !/\(\s*(any-)?hover\s*:/.test(name);
      out += head + (inside ? "{" + guardHover(block.slice(1, -1)) + "}" : block);
    } else if (!hovered(name)) out += head + block;
    else {
      const parts = selectors(name).map(apart), rest = parts.map((p) => p[0]).filter(Boolean), over = parts.map((p) => p[1]).filter(Boolean);
      // (Both halves stay where the rule was, so what overrides what doesn't change.)
      out += head.slice(0, head.length - head.trimStart().length) + (rest.length ? `${rest.join(",").trim()} ${block}\n` : "") + `@media (hover: hover) { ${over.join(",").trim()} ${block} }`;
    }
    i = from = end;
    if (i >= css.length) break;
  }
  return out;
}

export function touchHover() {
  return {
    name: "touch-hover",
    enforce: "pre",
    transform(code, id) {
      if (!/\/src\/.*\.css(\?|$)/.test(id) || !code.includes(":hover")) return null;
      return { code: guardHover(code), map: null };
    },
  };
}
