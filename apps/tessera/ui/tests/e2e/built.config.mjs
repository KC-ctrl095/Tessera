// The page as the apps have it (minified, its styles written shorter), for the browser suites: `BUILT=1 sh tests/e2e/run.sh …`.
// They reach into the app's own modules (`__mod`, cdp.mjs), so this build can hand each of them out. That makes more and other
// files of it than the real build, whose limits and first load therefore don't count here (docs/TESTING.md says what does).
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "vite";

const ui = fileURLToPath(new URL("../..", import.meta.url));
const HANDS = "\0hands-out";

const handsOut = {
  name: "tessera-hands-out-its-modules",
  resolveId: (id) => (id === "/hands-out.js" ? HANDS : undefined),
  load: (id) => id === HANDS
    ? `const all = import.meta.glob(["/src/**/*.{ts,tsx,json}", "!/src/**/*.d.ts", "!/src/**/*.worker.ts", "!/src/main.tsx"]);
       window.__mod = (name) => { const get = all["/src/" + name]; return get ? get() : Promise.reject(new Error("no module " + name)); };
       const libs = { "solid-js": () => import("solid-js"), "solid-js_store": () => import("solid-js/store"), dompurify: () => import("dompurify") };
       window.__lib = (name) => libs[name]();`
    : undefined,
  transformIndexHtml: { order: "pre", handler: (html) => html.replace(/(?=<script type="module")/, '<script type="module" src="/hands-out.js"></script>\n    ') },
};

export default async (env) => {
  const { config } = await loadConfigFromFile(env, `${ui}/vite.config.ts`);
  // A part keeps the name of its source: a suite can hold it back, or see that nobody asked for it. (The one that fetches a lost part again
  // is known by its own: src/lib/retryImport.ts.)
  const chunkFileNames = ({ facadeModuleId: at }) => `assets/${at?.startsWith(`${ui}src/`) && !at.endsWith("/chunkRecovery.ts") ? at.slice(ui.length) : "[name]"}-[hash].js`;
  return {
    ...config, root: ui, build: { ...config.build, rolldownOptions: { output: { chunkFileNames } } },
    plugins: [...config.plugins.flat(9).filter((p) => p && !/budget|audit|start-page/.test(p.name)), handsOut],
  };
};
