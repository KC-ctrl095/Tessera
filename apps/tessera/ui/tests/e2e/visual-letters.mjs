// The letters in a chart are as large as the chat's own and stay so at every width of the chat: in the charts of an
// answer and in a page an agent shows, on a phone that is folded and unfolded again. No empty room is left under one.
import { SHOTS, check, device, finish, inFrames, mock, readEarlier, run, signIn, sleep } from "./cdp.mjs";
import { landscape, place } from "../../dev/draw-fixture.mjs";
import { fence } from "../../dev/answer-fixture.mjs";

const PANE = ".pane.focused .transcript";
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const UPPER = [22, 18, 25, 0, 14, 30, 28], LOWER = [12, 9, 14, 0, 8, 16, 15];
const PAGE = `<div class="t-stats"><div>This week<b>220 <small>l</small></b></div><div>Last week<b>264 <small>l</small></b></div></div><div id="c"></div>
<script src="/board-lib/chart.js"></script><script>chart('#c', { type: 'bar', unit: 'l', labels: ${JSON.stringify(DAYS)}, series: [{ name: 'Upper bed', values: ${JSON.stringify(UPPER)} }, { name: 'Lower bed', values: ${JSON.stringify(LOWER)} }] })</script>`;
const WORDS = "The upper bed takes about twice as much as the lower one, and on Thursday it rained. ".repeat(8);
const ANSWER = ["Here is the week.", fence("chart", { type: "bar", title: "Water used per bed", unit: "l", labels: DAYS, series: [{ name: "Upper bed", data: UPPER }, { name: "Lower bed", data: LOWER }] }), place("page"), "And the beds from above:", place("map"), WORDS, WORDS, WORDS, WORDS].join("\n\n");

/** The days under a chart's columns: how large they are, which ones are there, whether two of them touch or one is cut off. */
const days = (chart) => `(() => {
  const box = document.querySelector('${chart}').getBoundingClientRect(), all = [...document.querySelectorAll('${chart} :is(text, .answer-categories span)')].filter((t) => ${JSON.stringify(DAYS)}.includes(t.textContent) && t.checkVisibility({ visibilityProperty: true }));
  const at = all.map((t) => { const r = document.createRange(); r.selectNodeContents(t); return r.getBoundingClientRect(); });
  return { size: parseFloat(getComputedStyle(all[0]).fontSize), days: all.map((t) => t.textContent).join(), touch: at.some((r, i) => i && r.left < at[i - 1].right + 1), cut: at.some((r) => r.left < box.left - 1 || r.right > box.right + 1) };
})()`;
/** The page an agent shows (0) or its picture (1): how it stands in the chat. */
const stands = (p, i = 0) => p.eval(`(() => {
  const fig = document.querySelectorAll('${PANE} .ivis')[${i}], box = fig.querySelector('.ivis-frame-box'), img = fig.querySelector('img'), body = fig.querySelector('.ivis-body').getBoundingClientRect(), is = (box ?? img).getBoundingClientRect();
  return { seen: is.top < innerHeight - 100 && is.bottom > 100, scale: box && +(is.width / box.offsetWidth).toFixed(2), shape: img && +(is.width / is.height).toFixed(2), empty: Math.round(body.height - is.height), more: !!fig.querySelector('.ivis-more') };
})()`);
const whole = (s) => s.seen && s.scale === 1 && (s.more || Math.abs(s.empty) <= 2);
const evenly = (which) => {
  const at = which.split(",").map((d) => DAYS.indexOf(d));
  return at.length > 2 && at.every((v, i) => i < 2 || v - at[i - 1] === at[1] - at[0]);
};

run(async () => {
  await mock("/__mock/reset");
  const { session, boards } = await mock("/__mock/draw-chat", { title: "Water", turns: [{ q: "How much water was it?", steps: [{ show: "page", title: "Water used this week", html: PAGE }, { show: "map", title: "The beds", image: landscape() }], answer: ANSWER }] });
  const size = (p, fs) => p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('fontSize', ${fs}))`);
  /** Up in the chat, where somebody reads: nothing here is at its end. */
  const open = async (p) => {
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${session.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('${PANE} .ivis')`, 20000);
    await readEarlier(p);
    await see(p);
    // (What is far from the screen is drawn when one comes to it.)
    await p.waitFor(`document.querySelector('${PANE} .ivis-frame-box.ready') && document.querySelector('${PANE} .answer-chart svg')`, 20000);
    await see(p);
  };
  const see = async (p, i = 0) => {
    // (With a turn of the wheel: a chat at its end goes back there from a scroll that is nobody's.)
    await p.eval(`(() => { document.querySelector('${PANE}').dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); document.querySelectorAll('${PANE} .ivis')[${i}].scrollIntoView({ block: 'center' }); })()`);
    await sleep(900);
  };
  const away = async (p) => {
    await p.eval(`(() => { const t = document.querySelector('${PANE}'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true })); t.scrollTop = t.scrollHeight; })()`);
    await sleep(400);
  };
  const letters = async (p) => ({ answer: await p.eval(days(`${PANE} .answer-chart`)), page: (await inFrames(p, boards.page, days("#c")))[0] });

  for (const [name, w, h, touch, dpr, theme] of [["cover", 344, 882, true, 2.625, "dark"], ["phone", 412, 915, true, 2.625, "light"], ["fold", 769, 693, true, 2.625, "light"], ["tablet", 822, 1316, true, 2.25, "dark"], ["wide tablet", 1316, 822, true, 2.25, "light"], ["laptop", 1536, 864, false, 1.25, "dark"]]) {
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Letters ${name}`);
    await p.theme(theme);
    await size(p, 14);
    await open(p);
    const normal = await letters(p);
    // Chosen while the chart stands there: it is drawn anew.
    await size(p, 22);
    await sleep(1500);
    await see(p);
    const largest = await letters(p);
    for (const kind of ["answer", "page"]) {
      const what = kind === "answer" ? "a chart of the answer" : "a chart in a page";
      check(largest[kind].size >= normal[kind].size * 1.45 && largest[kind].size >= 16, `${name}: the days under ${what} are as large as the words around it`, { normal: normal[kind], largest: largest[kind] });
      check(!largest[kind].touch && !largest[kind].cut && evenly(largest[kind].days) && !normal[kind].touch && !normal[kind].cut && evenly(normal[kind].days), `${name}: …none touches another or is cut off, and what has no room is left out in even steps`, { normal: normal[kind], largest: largest[kind] });
    }
    const s = await stands(p);
    check(whole(s), `${name}: …and the page is drawn in its own size, with nothing empty under it`, s);
    // The card with the values of a day.
    const spot = await p.eval(`(() => { const a = document.querySelector('${PANE} .answer-chart .answer-area'); a.scrollIntoView({ block: 'center' }); const r = a.getBoundingClientRect(); return [r.x + r.width * (5.5 / 7), r.y + r.height / 2]; })()`);
    await sleep(300);
    if (touch) await p.tap(...spot);
    else await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot[0], y: spot[1] });
    await sleep(500);
    await p.shot(`${SHOTS}/letters-${name.replace(" ", "-")}-${theme}.png`);
    const card = await p.eval(`(() => { const c = [...document.querySelectorAll('.answer-readout')].find((x) => x.checkVisibility({ opacityProperty: true, visibilityProperty: true })); if (!c) return null; const r = c.getBoundingClientRect(); return { text: c.innerText.replace(/\\s+/g, ' '), size: Math.min(...[...c.querySelectorAll('*')].filter((x) => x.childElementCount === 0 && x.textContent.trim()).map((x) => parseFloat(getComputedStyle(x).fontSize))), inside: r.left >= 0 && r.right <= innerWidth }; })()`);
    check(card && /Sat/.test(card.text) && /30/.test(card.text) && card.size >= 16 && card.inside, `${name}: …so are the values of a day`, card);
    check(!p.errors.length, `${name}: no page errors`, p.errors.slice(0, 3));
    await p.close();
  }

  // Closed and opened again: while one looks at it, and while it is out of sight and seen later.
  {
    const p = await device();
    await p.viewport(769, 693, true, 2.625);
    await signIn(p, "Letters folded");
    await size(p, 22);
    await open(p);
    await see(p, 1);
    const wide = await stands(p, 1);
    for (const out of [false, true]) {
      for (const [how, w, h] of [["closed", 344, 882], ["opened", 769, 693]]) {
        await see(p);
        if (out) await away(p);
        await p.viewport(w, h, true, 2.625);
        await sleep(out ? 1700 : 900);
        await see(p);
        const s = await stands(p), l = (await letters(p)).page;
        const tag = `a Fold ${how}${out ? " while the page is out of sight" : ""}`;
        check(whole(s), `${tag}: the page is drawn in its own size, with nothing empty under it`, s);
        check(l.size >= 16 && !l.touch && !l.cut, `${tag}: …and its letters stay large`, l);
        await see(p, 1);
        const m = await stands(p, 1);
        check(m.seen && Math.abs(m.shape - wide.shape) <= 0.02 && (m.more || Math.abs(m.empty) <= 2), `${tag}: a picture keeps its shape, with nothing empty under it`, m);
      }
    }
    // Two steps of width right after each other, as when the tiles are laid out anew after the window.
    const bad = [];
    for (let i = 0; i < 10; i++) {
      const width = (px) => `document.querySelector('${PANE} .ivis').style.width = '${px}px'`;
      await p.eval(width(358));
      await see(p);
      if (i % 2) await away(p);
      await p.eval(`(() => { ${width(334)}; setTimeout(() => { ${width(300)}; }, ${10 + i * 8}); })()`);
      await sleep(i % 2 ? 1700 : 900);
      await see(p);
      const s = await stands(p);
      if (!whole(s)) bad.push([i, s]);
    }
    check(!bad.length, "two steps of width right after each other: the page is drawn in its own size, with nothing empty under it", bad);
    check(!p.errors.length, "folded: no page errors", p.errors.slice(0, 3));
    await p.close();
  }
  finish();
});
