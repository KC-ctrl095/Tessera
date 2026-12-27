import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseHtml } from "parse5";
import { parse as parseJs } from "@babel/parser";
import { STARTUP_EDGES } from "./startup-edges.mjs";

export const LAUNCH_MODULES = {
  paired: "src/lib/e2e.ts",
  onboarding: "src/components/Onboarding.tsx",
  setup: "src/components/Setup.tsx",
  fileWindowShell: "src/components/files/FileWindow.tsx",
};

function localFile(reference, owner, html = false) {
  const base = new URL(owner, "https://emitted.invalid/");
  const url = new URL(reference, base);
  if (url.origin !== base.origin || (!html && !/^(?:\.?\.?\/|\/)/.test(reference))) throw new Error(`Uncounted external JavaScript: ${reference} from ${owner}`);
  return decodeURIComponent(url.pathname.slice(1));
}

/** Read the final HTML, not Rollup's entry flags: preload/script assets count too. */
function htmlSeeds(directory) {
  const roots = new Set(), styles = new Set();
  const addRoot = reference => {
    const name = localFile(reference, "index.html", true);
    if (!/\.[cm]?js$/.test(name)) throw new Error(`Uncounted executable HTML asset: ${reference}`);
    roots.add(name);
  };
  const inline = [];
  const html = parseHtml(readFileSync(resolve(directory, "index.html"), "utf8"));
  const walk = node => {
    const attrs = Object.fromEntries((node.attrs ?? []).map(a => [a.name, a.value]));
    if (Object.entries(attrs).some(([key, value]) => /^on[a-z]+$/i.test(key) || /^javascript:/i.test(value.trim()))) throw new Error("Uncounted inline HTML handler: use a measured script.");
    if (node.tagName === "base") throw new Error("Uncounted HTML base URL: use the emitted relative paths.");
    if (node.tagName === "script") {
      const type = attrs.type?.trim().toLowerCase();
      const executable = !type || type === "module" || /^(?:application|text)\/(?:x-)?(?:ecmascript|javascript(?:1\.[0-5])?|jscript|livescript)$/.test(type);
      if (!executable && !/^(?:application\/(?:ld\+)?json|text\/plain)$/.test(type)) throw new Error(`Uncounted script type: ${type}`);
      if (!executable) return;
      if (attrs.src !== undefined) addRoot(attrs.src);
      else {
        const code = (node.childNodes ?? []).map(n => n.value ?? "").join("");
        inline.push({ fileName: `index.html#script-${inline.length}`, code, bytes: Buffer.byteLength(code) });
      }
    }
    if (node.tagName === "link" && (/\bmodulepreload\b/i.test(attrs.rel ?? "") || (/\bpreload\b/i.test(attrs.rel ?? "") && attrs.as === "script"))) {
      if (!attrs.href) throw new Error("Uncounted HTML script preload without a URL.");
      addRoot(attrs.href);
    }
    if (node.tagName === "link" && /\bstylesheet\b/i.test(attrs.rel ?? "")) styles.add(localFile(attrs.href, "index.html", true));
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(html);
  if (!roots.size && !inline.length) throw new Error("No executable JavaScript in emitted index.html.");
  return { roots, inline, styles };
}

/** The page's style sheets: nothing is drawn before they are here and read. */
export function emittedStyles(directory) {
  const files = [...htmlSeeds(directory).styles].map(fileName => ({ fileName, bytes: statSync(resolve(directory, fileName)).size }));
  return { files, bytes: files.reduce((total, file) => total + file.bytes, 0) };
}

/** The two audited modules that repair a part: each imports one address that is known only when it runs. */
const REPAIRS = /\/src\/lib\/(?:chunkRecovery|retryImport)\.ts$/;

/** Catch post-hook imports, JS assets and workers missing from Rollup's chunk map. `runtime`: how many addresses may be unknown. */
function codeImports(code, owner, includeDynamic, runtime = 0) {
  const dependencies = new Set();
  dependencies.dynamicCounts = new Map();
  const ast = parseJs(code, { sourceType: "unambiguous", createImportExpressions: true });
  const literalOf = source => source?.type === "StringLiteral" ? source.value : source?.type === "TemplateLiteral" && !source.expressions.length ? source.quasis[0].value.cooked : null;
  const add = source => {
    const literal = literalOf(source);
    if (literal === null) throw new Error(`Uncounted JavaScript dependency in ${owner}`);
    const dep = localFile(literal, owner);
    dependencies.add(dep);
    return dep;
  };
  const walk = node => {
    if (!node || typeof node !== "object") return;
    if (/^(?:ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration)$/.test(node.type) && node.source) add(node.source);
    if (includeDynamic && node.type === 'ImportExpression' && (literalOf(node.source) !== null || --runtime < 0)) {
      const dep = add(node.source);
      dependencies.dynamicCounts.set(dep, (dependencies.dynamicCounts.get(dep) ?? 0) + 1);
    }
    if (node.type === "CallExpression" && /^(?:importScripts|require)$/.test(node.callee?.name)) node.arguments.forEach(add);
    const constructor = node.callee?.type === "MemberExpression" ? node.callee.property?.name : node.callee?.name;
    if (node.type === "NewExpression" && /^(?:SharedWorker|Worker)$/.test(constructor)) {
      const arg = node.arguments[0];
      add(arg?.type === "NewExpression" && arg.callee?.name === "URL" ? arg.arguments[0] : arg);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "extra") continue;
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") walk(value);
    }
  };
  walk(ast.program);
  return dependencies;
}

/** `mode` null: only what files need to run at all (their static imports), not what they may fetch themselves. */
function measure(bundle, directory, html, extra = [], mode = "static") {
  const outputs = new Map(Object.values(bundle).map(out => [out.fileName, out]));
  const files = new Map(html.inline.map(({ fileName, bytes }) => [fileName, { fileName, bytes }]));
  const seen = new Set();
  /** Counted because no list says when they are wanted, and who asks for them. */
  const unlisted = new Map();
  const identities = out => [out.facadeModuleId, ...(out.moduleIds ?? [])].filter(Boolean).map(id => id.replaceAll("\\", "/").split("?")[0]);
  const deferred = (out, dep, count) => {
    if (!outputs.has(dep)) throw new Error(`Uncounted startup JavaScript: ${dep}`);
    const sites = out.tesseraStartupEdges?.[dep];
    if (sites?.length >= count) return sites.every(site => !site.modes.includes(mode));
    unlisted.set(dep, out.fileName);
    return false;
  };
  const visit = name => {
    if (seen.has(name)) return;
    seen.add(name);
    const out = outputs.get(name);
    if (!out) throw new Error(`Uncounted JavaScript dependency: ${name}`);
    // CSS is not JavaScript; its existence is still required. Nothing else is silently skipped.
    const path = resolve(directory, name);
    const bytes = statSync(path).size;
    if (/\.css$/.test(name)) return;
    if (!/\.[cm]?js$/.test(name)) throw new Error(`Uncounted non-JavaScript dependency: ${name}`);
    files.set(name, { fileName: name, bytes });
    const code = readFileSync(path, "utf8");
    const deps = new Set([...(out.imports ?? []), ...codeImports(code, name, false)]);
    for (const dep of deps) visit(dep);
    if (mode === null) return;
    const parsed = codeImports(code, name, true, new Set(identities(out).filter(id => REPAIRS.test(id))).size);
    const all = new Set([...(out.dynamicImports ?? []), ...parsed]);
    for (const dep of all) if (!deps.has(dep) && !deferred(out, dep, Math.max(1, parsed.dynamicCounts.get(dep) ?? 0))) visit(dep);
  };
  for (const item of html.inline) for (const dep of codeImports(item.code, "index.html", true)) visit(dep);
  for (const name of [...html.roots, ...extra]) visit(name);
  const sorted = [...files.values()].sort((a, b) => a.fileName.localeCompare(b.fileName));
  return { files: sorted, bytes: sorted.reduce((total, file) => total + file.bytes, 0), unlisted };
}

export function emittedFirstLoad(bundle, directory) {
  return measure(bundle, directory, htmlSeeds(directory));
}

/** Explicit startup branches. E2E is awaited before a paired browser can show chat;
 * onboarding and FileWindow are separate, printed launch modes, not optional modals. */
export function emittedLaunchPaths(bundle, directory) {
  const html = htmlSeeds(directory);
  const chunks = Object.values(bundle).filter(out => out.type === "chunk");
  const chunkFor = source => {
    const found = chunks.filter(out => [out.facadeModuleId, ...(out.moduleIds ?? [])].some(id => id?.replaceAll("\\", "/").split("?")[0].endsWith(`/${source}`)));
    if (found.length !== 1) throw new Error(`Uncounted startup module ${source}: expected one emitted chunk, found ${found.length}`);
    return found[0].fileName;
  };
  const paths = { static: measure(bundle, directory, html) };
  for (const [mode, source] of Object.entries(LAUNCH_MODULES)) {
    const root = chunkFor(source);
    paths[mode] = measure(bundle, directory, html, [root], mode);
  }
  // A paired browser and what the app fetches by itself once it has settled (`file` in startup-edges.mjs).
  const soon = Object.entries(STARTUP_EDGES).filter(([, edge]) => edge.file).map(([source]) => chunkFor(source));
  paths.settled = measure(bundle, directory, html, [...paths.paired.files.map(file => file.fileName).filter(name => !name.includes("#")), ...soon], null);
  return paths;
}

/** `budgets` (tests/fixtures/first-load-budget.json): for a native start (`static`), a paired browser and all that follows
 * by itself, how many KiB, and in how many files; and for the page's `styles`. */
export function firstLoadBudget(budgets) {
  return {
    name: "tessera-first-load-budget",
    apply: "build",
    // Final emitted HTML/JS includes Vite's late import-analysis/preload helpers.
    writeBundle: {
      order: "post",
      sequential: true,
      handler(options, bundle) {
        const directory = options.dir ?? (options.file && dirname(options.file));
        if (!directory) this.error("Cannot measure first-load JavaScript without an output directory.");
        for (const mode of ["static", "paired", "settled"]) if (!Number.isFinite(budgets?.[mode]?.KiB) || !Number.isFinite(budgets[mode].files)) this.error(`Missing ${mode} JavaScript budget.`);
        if (!Number.isFinite(budgets.styles?.KiB)) this.error("Missing style sheet budget.");
        const paths = emittedLaunchPaths(bundle, directory);
        const violations = [], unlisted = new Map();
        for (const [mode, first] of Object.entries(paths)) {
          const limit = budgets[mode];
          const label = mode === "fileWindowShell" ? "FileWindow shell only" : mode;
          const scripts = first.files.map(file => file.fileName).filter(name => !name.includes("#"));
          const line = `${label} first-load JavaScript: ${(first.bytes / 1024).toFixed(1)} KiB in ${scripts.length} files (${first.bytes} emitted bytes; ${limit ? `budget ${limit.KiB} KiB in ${limit.files} files` : "reported, not gated"})`;
          console.log(line);
          // Bytes alone don't show it: the same code in forty files takes a phone far longer (chunks.mjs puts it together).
          if (!limit || (first.bytes <= limit.KiB * 1024 && scripts.length <= limit.files)) continue;
          violations.push(scripts.length > limit.files ? `${line}: ${scripts.join(", ")}` : line);
          first.unlisted.forEach((from, file) => unlisted.set(file, `${file} (asked for by ${from})`));
        }
        const cure = unlisted.size
          ? `Counted as start, since nothing says when it is wanted: ${[...unlisted.values()].join(", ")}. A part loaded on first use is named in build/startup-calls.mjs and build/startup-edges.mjs.`
          : "Load optional screens on first use instead.";
        if (violations.length) this.error(`${violations.join("; ")}. ${cure}`);
        const { bytes, files } = emittedStyles(directory), most = budgets.styles.KiB;
        const line = `style sheets of the page: ${(bytes / 1024).toFixed(1)} KiB in ${files.length} files (${bytes} emitted bytes; budget ${most} KiB)`;
        console.log(line);
        if (bytes > most * 1024) this.error(`${line}. The styles of an optional screen come with that screen.`);
      },
    },
  };
}
