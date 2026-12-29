// The start page as it is emitted. The app is its one script, with the libraries beside it. Its first picture stands in the
// page and waits for nothing: the styles keep their place among the others, but apply once the app draws (main.tsx). What
// every start of its kind asks for right away is fetched along with the page instead of a round later.
const source = (id) => id.replaceAll("\\", "/").split("?")[0];

export function startPage() {
  return {
    name: "tessera-start-page", apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, { bundle }) {
        const files = Object.values(bundle);
        const one = (what, test) => {
          const found = files.filter(test);
          if (found.length !== 1) throw new Error(`The start page expects ${what} in one file, found ${found.length}`);
          return found[0].fileName;
        };
        const part = (path) => one(path, (out) => out.type === "chunk" && out.moduleIds?.some((id) => source(id).endsWith(path)));
        const once = (from, to) => {
          if (html.split(from).length !== 2) throw new Error(`The start page has changed: ${from}`);
          html = html.replace(from, () => to);
        };
        /** Files with all they need to run, without what the page has anyway. */
        const whole = (...names) => {
          const all = new Set();
          const visit = (name) => { if (!html.includes(name) && !all.has(name)) { all.add(name); bundle[name].imports?.forEach(visit); } };
          names.forEach(visit);
          return [...all].map((name) => `./${name}`);
        };
        const app = part("/src/main.tsx");
        // (Vite writes a script for each file of the start. Only the app's own says which build this is: lib/onDemand.ts.)
        html = html.replace(/<script type="module" crossorigin src="\.\/([^"]+)"><\/script>/g, (tag, file) => (file === app ? tag : `<link rel="modulepreload" crossorigin href="./${file}">`));
        if (html.match(/<script [^>]*src=/g)?.length !== 1) throw new Error("The start page has one script: the app");
        once('<link rel="stylesheet" ', '<link rel="stylesheet" media="not all" fetchpriority="high" ');
        const font = `./${one("the font of its text", (out) => /\/hanken-grotesk-latin-wght-normal-[^/]+\.woff2$/.test(out.fileName))}`;
        once("var early = {};", `var early = ${JSON.stringify({
          apps: [font, ...whole(part("/@tauri-apps/api/core.js"), part("/@tauri-apps/api/event.js"))],
          paired: [font, ...whole(part("/src/lib/e2e.ts"))],
          unpaired: [font, ...whole(part("/src/components/Onboarding.tsx"))],
        })};`);
        return html;
      },
    },
  };
}
