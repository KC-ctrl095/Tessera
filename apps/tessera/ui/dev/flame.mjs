// Where a page's time goes, as a tree for scripts/flame.py: Chromium's own trace of its main thread. What the browser
// does (styles, layout, painting) stands under the function that asked for it.
//   const stop = await flame(p);  …the work to look at…  fs.writeFileSync("now.json", JSON.stringify(await stop({ title: "Now" })));
//   python3 scripts/flame.py page OUT.html before.json now.json
// A saved trace (also one from the browser's own tools): node dev/flame.mjs TRACE.json OUT.json [TITLE] [DIST]
import fs from "node:fs";
import path from "node:path";
import { SourceMap } from "node:module";
import { fileURLToPath } from "node:url";

const CATEGORIES = ["devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-v8.cpu_profiler", "v8", "v8.execute", "__metadata"];
/** What started the work. */
const CAUSE = { TimerFire: "Timers", FireAnimationFrame: "Animation frames", FireIdleCallback: "Idle work", EvaluateScript: "Starting scripts", "v8.evaluateModule": "Starting scripts", ParseHTML: "Reading the page" };
/** What the browser does itself. */
const WORK = {
  UpdateLayoutTree: "Styles", ParseAuthorStyleSheet: "Reading styles", Layout: "Layout", PrePaint: "Preparing to paint", Paint: "Painting", Layerize: "Layers", Commit: "Handing the picture over",
  UpdateLayer: "Layers", HitTest: "Finding what is touched", "IntersectionObserverController::computeIntersections": "Watching what is in view",
  "v8.compile": "Compiling scripts", "v8.compileModule": "Compiling scripts", "V8.CompileCode": "Compiling scripts", "v8.produceCache": "Compiling scripts",
  MinorGC: "Clearing memory", MajorGC: "Clearing memory", "V8.GCScavenger": "Clearing memory",
};

/** Starts to record. What it returns ends that and gives the tree. */
export async function flame(p) {
  const events = [];
  const off = p.on("Tracing.dataCollected", ({ value }) => events.push(...value));
  await p.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: CATEGORIES } });
  return async (options = {}) => {
    const done = new Promise((resolve) => p.on("Tracing.tracingComplete", resolve));
    await p.send("Tracing.end");
    await done;
    off();
    if (options.trace) fs.writeFileSync(options.trace, JSON.stringify({ traceEvents: events }));
    return tree(events, options);
  };
}

/** The page's thread is the one that ran the most of the app's scripts. */
function mainThread(events) {
  const spent = new Map();
  for (const e of events) if (e.ph === "X" && (e.name === "FunctionCall" || e.name === "EvaluateScript" || e.name === "v8.evaluateModule") && /^http/.test(e.args?.data?.url ?? "")) {
    const k = `${e.pid}:${e.tid}`;
    spent.set(k, (spent.get(k) ?? 0) + (e.dur ?? 0));
  }
  return [...spent].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** Every sample of the thread: when, for how long, and the functions, outermost first. */
function samples(events, pid) {
  const profiles = new Map();
  for (const e of events) {
    if (e.pid !== pid || (e.name !== "Profile" && e.name !== "ProfileChunk")) continue;
    let one = profiles.get(e.id);
    if (!one) profiles.set(e.id, (one = { at: 0, nodes: new Map(), out: [], tid: 0 }));
    const d = e.args.data;
    if (e.name === "Profile") { one.at = d.startTime; one.tid = e.tid; continue; }
    for (const n of d.cpuProfile?.nodes ?? []) one.nodes.set(n.id, n);
    (d.cpuProfile?.samples ?? []).forEach((id, i) => one.out.push([(one.at += d.timeDeltas[i]), id]));
  }
  const best = [...profiles.values()].sort((a, b) => b.out.length - a.out.length)[0];
  if (!best) return [];
  best.out.sort((a, b) => a[0] - b[0]);
  const stacks = new Map();
  const stack = (id) => {
    let s = stacks.get(id);
    if (!s) {
      const n = best.nodes.get(id);
      s = n ? [...(n.parent ? stack(n.parent) : []), n.callFrame] : [];
      stacks.set(id, s);
    }
    return s;
  };
  // A sample stands for the time until the next one. Two far apart mean that nothing ran.
  return best.out.map(([at, id], i) => ({ at, us: Math.min((best.out[i + 1]?.[0] ?? at + 200) - at, 5000), stack: stack(id) }));
}

const NATIVE = new Set(["(root)", "(program)", "(idle)"]);

/** What a function is called, from the source before and after the place where it begins. */
function called(before, after) {
  const id = after.match(/^(?!(?:async|return|await|if|function)\b)[\w$]+(?=\s*[(<])/)?.[0];
  if (id && (/\b(?:function\s*\*?|get|set|async|static)\s*$/.test(before) || /^[\w$]+\s*(?:<[^>]*>)?\([^()]*\)\s*(?::[^{=]+)?\{/.test(after))) return id;
  // `const open = createMemo(() => …)` is "open", `createEffect(() => …)` is "createEffect(…)".
  const given = before.match(/([\w$]+)\s*(?::[^=()]*)?=\s*(?:async\s*)?(?:function\s*)?\(?$/)?.[1] ?? before.match(/([\w$]+)\s*:\s*(?:async\s*)?(?:function\s*)?\(?$/)?.[1];
  const around = id ?? before.match(/([\w$]+)\((?:[^()]*,\s*)?(?:async\s*)?\(?$/)?.[1];
  return given ?? (around ? `${around}(…)` : "");
}

/** Names out of the built files: with their maps (`build.sourcemap`) next to them in `dist`. */
function namer(dist) {
  const maps = new Map(), known = new Map(), lines = new Map();
  const mapOf = (url) => {
    const file = path.basename(new URL(url).pathname);
    if (!maps.has(file)) {
      let map = null;
      for (const dir of dist ? [path.join(dist, "assets"), dist] : []) {
        try { map = new SourceMap(JSON.parse(fs.readFileSync(path.join(dir, `${file}.map`), "utf8"))); break; } catch {}
      }
      maps.set(file, map);
    }
    return maps.get(file);
  };
  const source = (map, name) => {
    const i = map.payload.sources.indexOf(name), key = `${name}|${i}`;
    if (!lines.has(key)) lines.set(key, (map.payload.sourcesContent?.[i] ?? "").split("\n"));
    return lines.get(key);
  };
  const file = (url) => {
    const lib = url.match(/node_modules\/(?:\.vite\/deps\/)?((?:@[^/]+[/_])?[^/?]+)/)?.[1];
    return { lib, short: (url.split("?")[0].split("/").pop() ?? "").replace(/\.(tsx?|m?js)$/, "") };
  };
  return (f) => {
    if (!f.url) return { name: f.functionName || "(browser)", kind: f.functionName === "(garbage collector)" ? "a" : "k" };
    const key = `${f.url}:${f.lineNumber}:${f.columnNumber}`;
    if (known.has(key)) return known.get(key);
    let name = f.functionName, url = f.url, line = f.lineNumber;
    const map = mapOf(f.url), e = map?.findEntry(f.lineNumber, f.columnNumber);
    if (e?.originalSource) {
      url = e.originalSource;
      line = e.originalLine;
      const text = source(map, e.originalSource)[line] ?? "";
      name = called(text.slice(0, e.originalColumn), text.slice(e.originalColumn));
    }
    const { lib, short } = file(url);
    const kind = lib ? (/^solid-js/.test(lib) ? "r" : /noble/.test(lib) ? "c" : "l") : "t";
    const out = { name: `${name || `line ${line + 1}`} · ${lib && kind !== "t" ? lib.replace("_", "/") : short}`, kind };
    known.set(key, out);
    return out;
  };
}

/** `per`: how many times the work was done, so the cost is that of one (`unit`). `whole`: with SolidJS's own functions. */
export function tree(events, { title = "", dist, whole = false, per = 1, unit = "ms" } = {}) {
  const thread = mainThread(events);
  if (!thread) throw Error("The trace holds no thread that ran the app");
  const [pid, tid] = thread.split(":").map(Number), name = namer(dist);
  const spans = events.filter((e) => e.ph === "X" && e.pid === pid && e.tid === tid && (CAUSE[e.name] || WORK[e.name] || e.name === "EventDispatch")).sort((a, b) => a.ts - b.ts || (b.dur ?? 0) - (a.dur ?? 0));
  const root = { n: "all", k: "r", s: 0, c: new Map() };
  let next = 0, open = [], total = 0;
  for (const { at, us, stack } of samples(events, pid)) {
    while (next < spans.length && spans[next].ts <= at) open.push(spans[next++]);
    open = open.filter((e) => e.ts + (e.dur ?? 0) >= at);
    const work = open.filter((e) => WORK[e.name]).map((e) => [WORK[e.name], /GC/.test(e.name) ? "a" : "k"]);
    if (stack.at(-1)?.functionName === "(idle)" && !work.length) continue;
    const cause = open.filter((e) => !WORK[e.name]).map((e) => [e.name === "EventDispatch" ? `Event: ${e.args?.data?.type ?? ""}` : CAUSE[e.name], "k"]).slice(0, 1);
    const frames = stack.filter((f) => !NATIVE.has(f.functionName)).map((f) => name(f));
    // Solid's own functions say little between the app's: only the last one stays, unless the whole is asked for.
    const calls = frames.filter((f, i) => whole || f.kind !== "r" || i === frames.length - 1).map((f) => [f.name, f.kind]);
    const line = [...cause, ...calls, ...work].filter((x, i, all) => !i || x[0] !== all[i - 1][0]);
    if (!line.length) line.push(["The browser itself", "k"]);
    let node = root;
    for (const [n, k] of line) {
      let kid = node.c.get(n);
      if (!kid) node.c.set(n, (kid = { n, k, s: 0, c: new Map() }));
      node = kid;
    }
    node.s += us;
    total += us;
  }
  const pack = (n) => [n.n, n.k, Math.round(n.s), [...n.c.values()].map(pack)];
  return { title, total: Math.round(total), cost: +(total / 1000 / per).toFixed(1), unit, kinds: { k: "Browser", r: "SolidJS" }, tree: pack(root) };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [trace, out, title, dist] = process.argv.slice(2);
  const { traceEvents } = JSON.parse(fs.readFileSync(trace, "utf8"));
  fs.writeFileSync(out, JSON.stringify(tree(traceEvents, { title, dist })));
}
