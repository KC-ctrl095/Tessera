// Which parts of the app travel in one file. Every file costs a request, and a round of its own over the network when it
// is only found in another one, and small ones compress badly: a start once asked for 134 of them.
import { LAUNCH_MODULES } from "./first-load-budget.mjs";
import { STARTUP_EDGES } from "./startup-edges.mjs";

const source = (id) => id.replaceAll("\\", "/").split("?")[0].replace(/^.*\/(?=(?:src|node_modules)\/|index\.html$)/, "");
/** What a start of another kind needs (pairing, setup, a file's own window) stays apart: it must not wait for what an open chat needs. */
const APART = new Set([...Object.values(LAUNCH_MODULES), "src/components/files/TextView.tsx"]);

/** The parts of the app that lead to a module: the start itself (`index.html`) and what is fetched on its own (`import()`). */
function leads(id, info) {
  const seen = new Set(), found = new Set();
  const up = (at) => {
    if (seen.has(at)) return;
    seen.add(at);
    const m = info(at);
    if (m?.isEntry || m?.dynamicImporters.length) found.add(source(at));
    m?.importers.forEach(up);
  };
  up(id);
  return [...found];
}

/** The file a module travels in; none: the bundler decides. */
export function fileOf(id, info) {
  const from = leads(id, info);
  // The first screen: the libraries, which seldom change (a browser still has them after an update), and the app.
  if (from.includes("index.html")) return /[\\/]node_modules[\\/]/.test(id) ? "vendor" : "index";
  // `file` in startup-edges.mjs: what the page that connects asks for when the network may be gone already (`connect`), what an
  // open chat asks for at once (`chat`), and what App.tsx fetches by itself when it has settled (`soon`). What other parts need
  // of that (`shared`) comes to them without the rest. `connect` goes first and has all it needs with it: a browser never asks
  // again for a file it once couldn't get, and with a common one it would lose most of the app.
  const files = new Set(from.map((part) => STARTUP_EDGES[part]?.file));
  if (files.has("connect")) return "connect";
  if (from.some((part) => APART.has(part))) return null;
  if (files.has("chat")) return "chat";
  return files.has("soon") ? (files.size > 1 ? "shared" : "soon") : null;
}

/** highlight.js comes as CommonJS, the only such library here. The bundler keeps its helper for modules of that kind in the
 * file they are in, and whoever else needs a helper (each of the files above) then fetches and runs all of it. */
export function oneKindOfModule() {
  return {
    name: "tessera-one-kind-of-module", apply: "build", enforce: "pre",
    transform: {
      filter: { id: /[\\/]highlight\.js[\\/]lib[\\/]/ },
      handler(code, id) {
        const plain = code.replace(/^module\.exports = (\w+);$/m, "export default $1;");
        if (plain === code || /^(?:module|exports)\b|\brequire\(/m.test(plain)) throw new Error(`No longer one plain export: ${id}`);
        return { code: plain, map: null };
      },
    },
  };
}

/** The bundler's own helper, which most files need, comes with the app. It makes a file of its own of it, without asking `fileOf`:
 * one more request, and lost together with whatever asked for it first. */
export function helperWithTheApp() {
  return {
    name: "tessera-helper-with-the-app", apply: "build",
    transform: {
      filter: { id: /[\\/]src[\\/]main\.tsx$/ },
      handler: (code) => ({ code: `${code}\nimport "\\0rolldown/runtime.js";\n`, map: null }),
    },
  };
}

export const chunks = { includeDependenciesRecursively: false, groups: [{ debugName: "start", name: (id, ctx) => fileOf(id, (at) => ctx.getModuleInfo(at)) }] };
