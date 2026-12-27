// From the page's first picture to the app there is one mark: it stands still, whole and in one ink, whatever draws it on
// the way (index.html, the splash, the connecting page). What the connecting page says comes under it, and only when
// connecting takes longer than a moment or failed: nobody sees a page flash by. Looked at in every frame.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

/** Every different frame from the page's beginning on, boxes in the screen's own dots. `wait`: how long the line to the server takes to open. */
const LOOK = `{
  const Line = window.WebSocket, wait = Number(sessionStorage.getItem('wait') ?? 0);
  window.WebSocket = class extends Line { set onopen(f) { super.onopen = f && ((e) => setTimeout(() => f.call(this, e), wait)); } get onopen() { return super.onopen; } };
  window.__frames = [];
  const lit = (e) => { let o = 1; for (; e; e = e.parentElement) { const s = getComputedStyle(e); o *= s.visibility === 'hidden' ? 0 : +s.opacity; } return Math.round(o * 100) / 100; };
  const look = () => {
    const marks = [...document.querySelectorAll('#first svg, .splash svg, .connect-mark svg')].filter((e) => e.getClientRects().length), m = marks[0], r = m?.getBoundingClientRect();
    const words = document.querySelector('.connect-screen .connect-card');
    const now = { app: !!document.querySelector('.workspace'), page: !!document.querySelector('.connect-screen'), marks: marks.length,
      mark: r && [r.x, r.y, r.width, r.height].map((v) => Math.round(v * devicePixelRatio)).join(), lit: m && lit(m), ink: m && getComputedStyle(m).fill, ground: document.body && [document.body, document.documentElement].map((e) => getComputedStyle(e).backgroundColor).find((c) => c !== 'rgba(0, 0, 0, 0)'), words: !!words && lit(words) > 0 };
    const { at, ...last } = __frames.at(-1) ?? {};
    if (marks.length || __frames.length) if (JSON.stringify(now) !== JSON.stringify(last)) __frames.push({ at: Math.round(performance.now()), ...now });
    if (!now.app) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}`;
/** Starts the page anew and says what was seen until the app is there, or for \`ms\` if it never is. */
const start = async (p, { wait = 0, ms = 0 } = {}) => {
  await p.eval(`sessionStorage.setItem('wait', '${wait}'), window.__before = true`);
  await p.send("Page.reload");
  await p.waitFor(`!window.__before && window.__frames?.some((f) => ${ms ? "f.page" : "f.app"})`, 30000);
  await sleep(ms);
  return p.eval("__frames");
};
/** The one mark, in every frame that isn't the app yet. */
const still = (frames) => {
  const all = frames.filter((f) => !f.app), first = all[0];
  return all.length > 0 && all.every((f) => f.marks === 1 && f.lit === 1 && f.mark === first.mark && f.ink === first.ink && f.ground === first.ground);
};
const middle = (f, w, h, dpr) => f.mark.split(",").every((v, i) => Math.abs(v / dpr - [(w - 48) / 2, (h - 48) / 2, 48, 48][i]) < 0.5);
const page = (frames) => frames.find((f) => f.page)?.at, said = (frames) => frames.find((f) => f.words)?.at;

run(async () => {
  for (const [tag, w, h, touch, dpr] of [["phone", 412, 915, true, 2.625], ["cover", 344, 882, true, 2.625], ["desktop", 1440, 900, false, 1]]) for (const theme of ["dark", "light"]) {
    const at = `${tag} ${theme}`;
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Mark ${tag}`);
    await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('theme', '${theme}'))`);
    await sleep(600); // It is kept a moment later.
    await p.send("Page.addScriptToEvaluateOnNewDocument", { source: LOOK });

    // ── through at once ──
    let seen = await start(p);
    check(middle(seen[0], w, h, dpr) && still(seen), `${at}: one mark in the middle, the same in every frame until the app is there`, seen);
    // (On a slow computer even this can take longer than a moment. Then it may say so, but never before.)
    const took = seen.find((f) => f.app).at - page(seen);
    check(said(seen) === undefined ? true : said(seen) - page(seen) >= 380, `${at}: no connecting page flashes by`, { took, seen });

    // ── a slow line ──
    seen = await start(p, { wait: 1500 });
    check(middle(seen[0], w, h, dpr) && still(seen), `${at}: the mark stays when connecting takes longer`, seen);
    check(said(seen) - page(seen) >= 380, `${at}: …and what it says comes under it after a moment`, seen);

    // ── no way to the server ──
    await mock("/__mock/drop?hard=1&for=90000");
    seen = await start(p, { ms: 2500 });
    const now = await p.eval(`(() => { const s = document.querySelector('.connect-screen'), b = (q) => { const r = s.querySelector(q)?.getBoundingClientRect(); return r && [r.top, r.bottom]; }; return { title: s.querySelector('h1').textContent, mark: b('.connect-mark svg'), h1: b('h1'), button: b('.btn-primary'), fits: s.scrollHeight <= s.clientHeight && s.scrollWidth <= s.clientWidth }; })()`);
    check(middle(seen[0], w, h, dpr) && still(seen), `${at}: the mark stays when it can't connect, too`, seen);
    check(["Can't reach your server", "You're offline"].includes(now.title) && now.fits && now.h1[0] >= now.mark[1] + 24 && now.button[1] < h, `${at}: what is wrong and Retry now stand under it`, now);
    await p.shot(`${SHOTS}/start-mark-${tag}-away-${theme}.png`);
    await mock("/__mock/drop?for=0");
    check(!p.errors.length, `${at}: no page errors`, p.errors.slice(0, 4));
    await p.close();
  }

  // Lying on its side a phone has too little room under the middle: the mark goes up then, and nothing is cut off.
  await mock("/__mock/reset");
  const p = await device();
  await p.viewport(915, 412, true, 2.625);
  await signIn(p, "Mark on its side");
  await mock("/__mock/drop?hard=1&for=90000");
  await p.eval("window.__before = true");
  await p.send("Page.reload");
  await p.waitFor(`!window.__before && document.querySelector('.connect-screen .btn-primary') && document.querySelector('.connect-screen .conn-error')`, 20000);
  await sleep(400);
  const side = await p.eval(`(() => { const s = document.querySelector('.connect-screen'), b = (q) => { const r = s.querySelector(q).getBoundingClientRect(); return [r.top, r.bottom]; }; return { mark: b('.connect-mark svg'), h1: b('h1'), button: b('.btn-primary'), end: s.scrollHeight - s.clientHeight }; })()`);
  check(side.mark[0] >= 24 && side.h1[0] >= side.mark[1] + 24 && side.button[1] <= 412 + side.end, "a phone on its side: the mark makes room, everything can be read", side);
  await p.shot(`${SHOTS}/start-mark-side.png`);
  await mock("/__mock/drop?for=0");
  await p.close();
  finish();
});
