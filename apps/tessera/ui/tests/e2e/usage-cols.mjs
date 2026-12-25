// Not a suite: the Usage chart (components/UsageChart.tsx) as the suites find it.
import { sleep } from "./cdp.mjs";

/** What the line over the chart names (without its "by day"). */
export const DATE = `[...document.querySelector('.usage-when-text').childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('')`;

/** The report asked for has come, the zoom and the scale have stopped. */
export const settle = async (p) => {
  await sleep(200);
  await p.waitFor(`!document.querySelector('.usage.refreshing') && !document.querySelector('.usage-bar .icon-btn.spin') && !document.querySelector('.usage-wait .usage-spinner')`, 15000);
  await sleep(350);
};

/**
 * The columns as the mouse finds them, left to right: what the chart names at every quarter pixel of the plot, with the
 * number it then shows, how wide the column is and its middle on the page.
 */
export const columns = (p) =>
  p.eval(`(() => {
    const svg = document.querySelector('.usage-plot svg'), box = svg.getBoundingClientRect(), left = box.left + +svg.querySelector('.usage-base').getAttribute('x1');
    const move = (type, x) => svg.dispatchEvent(new PointerEvent(type, { bubbles: type !== 'pointerleave', pointerType: 'mouse', pointerId: 1, clientX: x, clientY: box.top + 40 }));
    const out = [];
    for (let x = left + 0.125; x < box.right; x += 0.25) {
      move('pointermove', x);
      const when = ${DATE};
      if (out.length && out[out.length - 1].when === when) { out[out.length - 1].w += 0.25; out[out.length - 1].to = x; }
      else out.push({ when, value: document.querySelector('.usage-read-value strong').textContent, w: 0.25, from: x, to: x });
    }
    move('pointerleave', 0);
    return out.map((c) => ({ when: c.when, value: c.value, w: c.w, x: (c.from + c.to) / 2, y: box.top + box.height * 0.55, width: box.right - left }));
  })()`);

/** The chart in view, then its columns where they now are. */
export const inView = async (p) => {
  await p.eval(`document.querySelector('.usage-read').scrollIntoView({ block: 'start' })`);
  await sleep(100);
  return columns(p);
};

/** The line down the column looked at, on the page (null: none). */
export const hair = (p) => p.eval(`(() => { const l = document.querySelector('.usage-plot .usage-hair'); if (!l) return null; const s = l.ownerSVGElement.getBoundingClientRect(); return s.left + +l.getAttribute('x1'); })()`);
