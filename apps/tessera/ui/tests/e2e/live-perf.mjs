// What a long running turn costs on a phone (not in the default list; numbers for review, no targets): a turn at
// work after STEPS (300) steps, opened on a 412 px phone at 4x CPU, then STEP_UPDATES (30) more steps arriving one by
// one, then 5 s of nothing new. Prints JSON: time to open, rows and elements drawn, per update script/layout/style
// time and DOM churn, idle cost. Synthetic mock data only.
//   PERF_OUT=<file.json> sh tests/e2e/run.sh live-perf          PERF_FLAME=<file.json>: its flame graph (scripts/flame.py)
import fs from "node:fs";
import { device, finish, mock, run, signIn, sleep } from "./cdp.mjs";
import { flame } from "../../dev/flame.mjs";

const STEPS = Number(process.env.STEPS ?? 300);
const UPDATES = Number(process.env.STEP_UPDATES ?? 30);
const metrics = async (p) => Object.fromEntries((await p.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
const KEYS = ["TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "LayoutCount", "RecalcStyleCount"];
const diff = (a, b, n = 1) => Object.fromEntries(KEYS.map((k) => [k, k.endsWith("Count") ? +((b[k] - a[k]) / n).toFixed(1) : +(((b[k] - a[k]) * 1000) / n).toFixed(2)]));
const stats = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return { n: s.length, median: +(s[Math.floor(s.length / 2)] ?? 0).toFixed(2), p95: +(s[Math.floor(s.length * 0.95)] ?? 0).toFixed(2), max: +(s.at(-1) ?? 0).toFixed(2) };
};

run(async () => {
  await mock("/__mock/reset");
  const f = await mock("/__mock/live-wall", { phase: "seed", steps: STEPS });
  const p = await device();
  await p.viewport(412, 915, true, 2.625);
  // Each history event: the time its handler took and the time to the end of the frame that shows it.
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    const m = window.__live = { on: false, handler: [], frame: [], long: [] };
    const d = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
    Object.defineProperty(WebSocket.prototype, 'onmessage', { configurable: true, get: d.get, set(fn) {
      d.set.call(this, fn && function (e) {
        const watch = m.on && typeof e.data === 'string' && e.data.includes('${f.id}') && (e.data.includes('entry_added') || e.data.includes('tool_started'));
        const t0 = performance.now();
        const r = fn.call(this, e);
        if (watch) {
          m.handler.push(performance.now() - t0);
          requestAnimationFrame(() => setTimeout(() => m.frame.push(performance.now() - t0), 0));
        }
        return r;
      });
    }});
    new PerformanceObserver((l) => { if (m.on) for (const x of l.getEntries()) m.long.push(x.duration); }).observe({ type: 'longtask' });
  })()` });
  await signIn(p, "Live perf");
  await p.theme("dark");
  await p.send("Performance.enable");
  await p.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  const open = await p.eval(`(async () => {
    const m = await __mod('lib/workspace.ts'), s = await __mod('lib/store.ts');
    const began = performance.now();
    m.openSession('${f.id}', { pane: m.workspace.focused() });
    await new Promise((resolve) => { const tick = () => (s.state.sessions['${f.id}']?.loaded && document.querySelector('.pane.focused .transcript-inner > .item') ? resolve() : requestAnimationFrame(tick)); tick(); });
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    return performance.now() - began;
  })()`);
  await sleep(1500);
  const drawn = () => p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript-inner'); return { rows: t.querySelectorAll(':scope > .item').length, elements: t.querySelectorAll('*').length, toolRows: t.querySelectorAll('.tool').length }; })()`);
  const atOpen = await drawn();
  // DOM churn while steps arrive: elements added and removed anywhere in the transcript.
  await p.eval(`(() => {
    const c = window.__churn = { added: 0, removed: 0 };
    window.__churnObs = new MutationObserver((list) => { for (const r of list) { for (const n of r.addedNodes) if (n.nodeType === 1) c.added += 1 + n.querySelectorAll('*').length; for (const n of r.removedNodes) if (n.nodeType === 1) c.removed += 1 + n.querySelectorAll('*').length; } });
    window.__churnObs.observe(document.querySelector('.pane.focused .transcript-inner'), { childList: true, subtree: true });
    window.__live.on = true;
  })()`);
  const stop = process.env.PERF_FLAME && (await flame(p));
  const m0 = await metrics(p);
  for (let i = 0; i < UPDATES; i++) {
    await mock("/__mock/live-wall", { phase: "step" });
    await sleep(500);
  }
  await sleep(800);
  const m1 = await metrics(p);
  if (stop) fs.writeFileSync(process.env.PERF_FLAME, JSON.stringify(await stop({ title: "A turn at work", per: UPDATES, unit: "ms an update" })));
  const live = await p.eval(`(() => { window.__live.on = false; window.__churnObs.disconnect(); return { handler: window.__live.handler, frame: window.__live.frame, long: window.__live.long, churn: window.__churn }; })()`);
  const atEnd = await drawn();
  // Nothing new for 5 s: what the screen costs while the agent works on one step (clocks, indicators).
  const i0 = await metrics(p);
  await sleep(5000);
  const i1 = await metrics(p);
  const out = {
    label: process.env.PERF_LABEL ?? "",
    steps: STEPS,
    viewport: "412x915 @2.625, 4x CPU",
    openMs: +open.toFixed(1),
    atOpen,
    atEnd,
    perUpdate: diff(m0, m1, UPDATES),
    events: { handlerMs: stats(live.handler), toFrameEndMs: stats(live.frame), longTasks: stats(live.long) },
    churnPerUpdate: { added: +(live.churn.added / UPDATES).toFixed(1), removed: +(live.churn.removed / UPDATES).toFixed(1) },
    idlePerSecond: diff(i0, i1, 5),
    errors: p.errors,
  };
  console.log("LIVE-PERF", JSON.stringify(out, null, 2));
  if (process.env.PERF_OUT) fs.writeFileSync(process.env.PERF_OUT, JSON.stringify(out, null, 2));
  await p.close();
  finish();
});
