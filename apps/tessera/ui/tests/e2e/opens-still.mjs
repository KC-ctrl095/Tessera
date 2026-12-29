// A chat that was just opened stands still. Its older rows are skipped by the browser (`settled` in chat.css), but only from when
// they are out of sight: switched while they are on the screen they are laid out anew under the reader's eyes, and the browser
// counts the whole chat as moved. Counted, no clock:
//  1. rows and pages of rows that begin to be skipped while they are on the screen: none, on opening, a page further up, at a new message;
//  2. what the browser says has moved in the chat (layout-shift) after its first picture: nothing;
//  3. the rows out of sight are skipped all the same, also those that were on the screen at first.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const pane = ".pane.focused";
const WATCH = `(() => {
  const w = window.__still = { switched: [], moved: 0, what: [] };
  const seen = (e) => { const t = e.closest('.transcript')?.getBoundingClientRect(), r = e.getBoundingClientRect(); return !!t && r.height > 0 && r.bottom > t.top + 1 && r.top < t.bottom - 1; };
  new MutationObserver((all) => { for (const m of all) { const e = m.target; if (e.matches?.('.item, .item-page') && e.classList.contains('settled') && !/\\bsettled\\b/.test(m.oldValue ?? '') && seen(e)) w.switched.push(e.textContent.trim().slice(0, 40)); } }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) for (const s of e.sources) { const n = s.node?.nodeType === 1 ? s.node : s.node?.parentElement; if (n?.closest('.transcript')) { w.moved += e.value; w.what.push([n.className, Math.round(s.previousRect.y), Math.round(s.currentRect.y)]); break; } } }).observe({ type: 'layout-shift' });
})()`;
const still = (p) => p.eval(`({ ...__still, moved: Math.round(__still.moved * 1e4) / 1e4, what: __still.what.slice(0, 4) })`);
const rows = (p) => p.eval(`(() => { const t = document.querySelector('${pane} .transcript').getBoundingClientRect(), all = [...document.querySelectorAll('${pane} .item')].filter((e) => e.offsetHeight), on = (e) => { const r = e.getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom; };
  return { rows: all.length, onScreen: all.filter(on).length, drawn: all.filter((e) => !e.matches('.settled, .item-page.settled *')).length }; })()`);
const talk = (n) => Array.from({ length: n * 2 }, (_, i) => (i % 2 ? { kind: "assistant", text: `Answer ${(i + 1) / 2}: the north bed has enough water.` } : { kind: "user", text: `Question ${i / 2 + 1}: is the north bed dry?` }));

run(async () => {
  for (const [size, w, h, touch, dpr] of [["desktop", 1440, 900, false, 1], ["phone", 412, 915, true, 2.625]]) {
    await mock("/__mock/reset");
    const c = await wsClient("Another device"), id = (await c.rpc("mock_session", { title: "Short talk", entries: talk(60) })).result.id;
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, "Still");
    await p.eval("document.fonts.ready.then(() => 1)");
    await p.eval(WATCH);
    await p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession('${id}', { pane: m.workspace.focused() }); })`);
    await p.waitFor(`document.querySelectorAll('${pane} .item').length > 20`);
    await sleep(1200);
    let s = await still(p), r = await rows(p);
    check(r.onScreen > 10, `${size}: more rows on the screen than the newest eight, which are never skipped (${r.onScreen})`, r);
    check(!s.switched.length, `${size}: opened, no row on the screen begins to be skipped (${s.switched.length})`, s.switched);
    check(s.moved === 0, `${size}: opened, nothing in the chat moves (${s.moved})`, s.what);
    check(r.rows - r.drawn > 20, `${size}: the rows out of sight are skipped (${r.rows - r.drawn} of ${r.rows})`, r);
    // One that grew before it was ever skipped (a step opened, a picture that came) keeps its height once it is out of sight.
    const box = `const t = document.querySelector('${pane} .transcript'), v = t.getBoundingClientRect(), r = window.__grown?.getBoundingClientRect();`;
    const grown = await p.eval(`(() => { ${box} const all = [...t.querySelectorAll('.item')].slice(0, -8); window.__grown = all.find((e) => !e.matches('.settled') && e.getBoundingClientRect().top > v.top); __grown.style.paddingBottom = '240px'; return { row: __grown.offsetHeight, high: t.scrollHeight }; })()`);
    for (let i = 0; i < 8; i++) { await p.eval(`(() => { ${box} t.dispatchEvent(new WheelEvent('wheel', { deltaY: -60, bubbles: true })); t.scrollTop -= 200; })()`); await sleep(120); }
    const gone = await p.eval(`(() => { ${box} return { row: Math.round(r.height), high: t.scrollHeight, away: r.top > v.bottom, skipped: __grown.matches('.settled') }; })()`);
    check(gone.away && gone.skipped && Math.abs(gone.high - grown.high) <= 2, `${size}: a row that grew on the screen keeps its height when it is skipped (${grown.high} and ${gone.high} px)`, { grown, gone });
    // A page further up.
    const first = r.rows;
    await p.eval(`(() => { const t = document.querySelector('${pane} .transcript'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -60, bubbles: true })); t.scrollTop = 40; })()`);
    await sleep(600);
    await p.eval(`document.querySelector('${pane} .load-more button')?.click()`);
    await p.waitFor(`document.querySelectorAll('${pane} .item').length > ${first}`, 5000).catch(() => {});
    await sleep(900);
    s = await still(p); r = await rows(p);
    check(!s.switched.length, `${size}: a page further up, no row on the screen begins to be skipped (${s.switched.length})`, s.switched);
    check(r.drawn <= r.onScreen + 12, `${size}: what was on the screen first is skipped now that it is gone (${r.drawn} drawn, ${r.onScreen} on the screen)`, r);
    // New messages push rows out of the newest eight while they are still on the screen.
    await p.eval(`document.querySelector('${pane} .jump-latest')?.click()`);
    await sleep(900);
    for (let i = 0; i < 3; i++) { await c.rpc("send", { session_id: id, content: [{ type: "text", text: "Say hello." }] }); await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${id}'].info.status === 'idle')`, 15000); await sleep(400); }
    s = await still(p);
    check(!s.switched.length, `${size}: new messages, no row on the screen begins to be skipped (${s.switched.length})`, s.switched);
    check(!p.errors.length, `${size}: no page errors`, p.errors.slice(0, 2));
    c.close();
    await p.close();
  }
  finish();
});
