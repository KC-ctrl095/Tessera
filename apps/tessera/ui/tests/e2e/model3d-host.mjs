// A stand-in chat for the 3D model page (crates/model3d): the page is the real
// one, wrapped by `board::document_with` (examples/pages.rs), sent with the
// board's policy header and framed sandboxed in a scrolling column that takes
// its height from the page, as InlineVisual does.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCRATCH, sleep } from "./cdp.mjs";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

/** The sample pages, built from this checkout (MODEL3D_PAGES: already built). */
export function buildPages(files = []) {
  if (process.env.MODEL3D_PAGES) return process.env.MODEL3D_PAGES;
  const out = path.join(SCRATCH, "model-pages");
  const local = path.join(os.homedir(), ".cargo/bin/cargo");
  const cargo = fs.existsSync(local) ? local : "cargo";
  const run = spawnSync(cargo, ["run", "--quiet", "-p", "tessera-model3d", "--example", "pages", "--", out, ...files], { cwd: ROOT, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`couldn't build the sample pages: ${run.error?.message ?? run.stderr}`);
  return out;
}

const THEMES = {
  dark: { page: "#0a0a0a", card: "#161616", line: "#262626", text: "#ededed" },
  light: { page: "#f2f2f2", card: "#ffffff", line: "#dddddd", text: "#171717" },
};

export async function serve(pages) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const origin = `http://127.0.0.1:${server.address().port}`;
    requests.push(url.pathname);
    const send = (type, body, more = {}) => {
      res.writeHead(200, { "content-type": type, ...more });
      res.end(body);
    };
    if (url.pathname.startsWith("/board-lib/")) {
      const file = path.join(ROOT, "assets/board-lib", path.normalize(url.pathname.slice("/board-lib/".length)));
      return send("text/javascript", fs.readFileSync(file), { "access-control-allow-origin": "*" });
    }
    if (url.pathname.startsWith("/page/")) {
      let doc = fs.readFileSync(path.join(pages, `${path.basename(url.pathname)}.html`), "utf8").replaceAll("http://127.0.0.1:1/", `${origin}/`);
      // The enlarged copy (`full=1`) says so on its root element.
      if (url.searchParams.has("full")) doc = doc.replace("<html>", "<html data-full>");
      const policy = doc.match(/Content-Security-Policy" content="([^"]*)"/)[1];
      return send("text/html; charset=utf-8", doc, { "content-security-policy": `${policy}; sandbox allow-scripts` });
    }
    if (url.pathname !== "/host") {
      res.writeHead(404);
      return res.end();
    }
    const name = url.searchParams.get("page");
    const theme = THEMES[name.endsWith("light") ? "light" : "dark"];
    const full = url.searchParams.has("full");
    const title = url.searchParams.get("title") ?? "Box with a lid";
    send("text/html; charset=utf-8", `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;background:${theme.page};color:${theme.text};font:15px/1.5 system-ui,sans-serif}
.col{max-width:${Number(url.searchParams.get("col")) || 760}px;margin:0 auto;padding:12px;box-sizing:border-box}
.card{background:${theme.card};border:1px solid ${theme.line};border-radius:6px;padding:14px 16px}
.title{font-weight:600;margin-bottom:12px}
iframe{display:block;width:100%;height:280px;border:0;color-scheme:${name.endsWith("light") ? "light" : "dark"}}
.full{position:fixed;inset:0;background:${theme.card}}.full iframe{height:100%}</style>
${full
    ? `<div class="full"><iframe sandbox="allow-scripts" name="word ${(url.searchParams.get("view") ?? "").replace(/[^\w.,-]/g, "")}" src="/page/${name}?full=1"></iframe></div>`
    : `<div class="col"><p style="height:${url.searchParams.get("above") ?? 40}px;margin:0"></p><div class="card"><div class="title">${title}</div><iframe sandbox="allow-scripts" src="/page/${name}"></iframe></div><p style="height:900px">More of the chat below.</p></div>`}
<script>window.sizes=[];const f=document.querySelector('iframe');
addEventListener('message',e=>{if(e.source!==f.contentWindow)return;if(e.data?.tessera==='view')window.view=e.data.view;if(e.data?.tessera!=='size')return;sizes.push(e.data);if(!${full})f.style.height=e.data.height+'px'});</script>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
}

/** Loads the stand-in chat and returns a handle on the page inside its frame. */
export async function open(p, host, name, { full = false, title, above, col, view } = {}) {
  const q = new URLSearchParams({ page: name, ...(full ? { full: "1" } : {}), ...(title ? { title } : {}), ...(above !== undefined ? { above: String(above) } : {}), ...(col ? { col: String(col) } : {}), ...(view ? { view } : {}) });
  await p.goto(`${host.origin}/host?${q}`, 200);
  let session, own = null;
  const errors = [];
  const t0 = Date.now();
  // A sandboxed frame usually gets a process (and a target) of its own.
  while (!session && Date.now() - t0 < 20000) {
    const { targetInfos } = await p.conn.send("Target.getTargets", {});
    // This window's own frame: another window may show the same page.
    const { root } = await p.send("DOM.getDocument", {});
    const { nodeId } = await p.send("DOM.querySelector", { nodeId: root.nodeId, selector: "iframe" });
    const own_ = nodeId ? (await p.send("DOM.describeNode", { nodeId })).node.frameId : null;
    const target = targetInfos.find((t) => t.type === "iframe" && t.targetId === own_ && t.url.includes(`/page/${name}`));
    if (target) session = (await p.conn.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
    else {
      const inner = (await p.send("Page.getFrameTree")).frameTree.childFrames?.[0]?.frame;
      if (inner?.url.includes(`/page/${name}`)) {
        own = (await p.send("Page.createIsolatedWorld", { frameId: inner.id, grantUniveralAccess: true })).executionContextId;
        break;
      }
      await sleep(100);
    }
  }
  if (!session && own === null) throw new Error("the page's frame didn't appear");
  if (session) {
    await p.conn.send("Runtime.enable", {}, session);
    // A frame with a process of its own has to be told about the fingers too,
    // or its pointer stays a mouse.
    if (await p.eval("matchMedia('(pointer: coarse)').matches")) {
      await p.conn.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, session).catch(() => {});
    }
    p.conn.on(session, "Runtime.exceptionThrown", (e) => errors.push(e.exceptionDetails?.exception?.description ?? e.exceptionDetails?.text));
  }
  const evaluate = async (expr) => {
    const r = await p.conn.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true, ...(own === null ? {} : { contextId: own }) }, session ?? p.sid);
    if (r.exceptionDetails) throw new Error("eval: " + JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result.value;
  };
  const until = async (expr, ms = 20000) => {
    const t = Date.now();
    while (Date.now() - t < ms) {
      if (await evaluate(`!!(${expr})`).catch(() => false)) return true;
      await sleep(100);
    }
    return false;
  };
  const ready = await until(`document.querySelector('canvas[data-ready], .m-fail:not([hidden])')`);
  await sleep(450); // measure.js reports after its first scan
  return {
    errors,
    ready,
    eval: evaluate,
    until,
    /** Where an element of the framed page is in the window. */
    async box(selector) {
      const inner = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
      if (!inner) return null;
      const outer = await p.eval(`(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
      return { x: outer.x + inner.x, y: outer.y + inner.y, w: inner.w, h: inner.h, cx: outer.x + inner.x + inner.w / 2, cy: outer.y + inner.y + inner.h / 2 };
    },
    detach: () => (session ? p.conn.send("Target.detachFromTarget", { sessionId: session }).catch(() => {}) : null),
  };
}
