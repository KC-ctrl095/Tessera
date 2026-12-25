// What a running turn's line opened can be closed again by the same line, on a
// phone too. Opened with the end of the chat still in view, the page used to keep following the turn's
// work: the line slid up and off the screen as the turn went on, and a tap landed on whatever moved under
// the finger. Opened, the line gives way upward as its list grows and stops at the top of the view, and one
// tap closes it. The plan opens and closes the same way, by its own line. Synthetic content (the mock's
// work log turn), phone by touch and desktop by mouse.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const WORK = "Go through every dependency and tell me which three to upgrade first. Check the advisories, the changelogs and what blocks the next compiler, and keep a work log as you go.";
const head = `[...document.querySelectorAll('.pane.focused .work-head')].at(-1)`;
const planHead = `[...document.querySelectorAll('.pane.focused .plan-heading')].at(-1)`;
/** The line only ever goes up, a device pixel aside, and never closer to the top of the view than 16 px. */
const rises = (from, at) => at.every((y, i) => y <= (i ? at[i - 1] : from) + 1 && y > 15);

// In a long chat the running turn's line is the last thing on the screen, and opened there nothing of
// its work would be seen: the line gives way for its newest steps, for no more than those (what is
// pressed stays under the finger), and goes on up only as the work does.
async function atTheFoot(p, label, touch, steps = 40) {
  const wall = (x) => mock("/__mock/live-wall", x);
  const { id } = await wall({ phase: "seed", id: `ses_foot_${label}_${steps}`, claude: true, steps, notes: Math.ceil(steps / 5), history: 3, title: "Long audit", elapsed: 900000 });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`!!document.querySelector('.pane.focused .turn-fold.live .turn-fold-head')`, 15000);
  await sleep(1200);
  const look = () => p.eval(`(() => { const h = ${head}, c = h.closest('.transcript'), v = c.getBoundingClientRect(), r = h.getBoundingClientRect();
    const rows = [...c.querySelectorAll('.work-history')].filter(e => { const b = e.getBoundingClientRect(); return b.height && b.top >= v.top && b.bottom <= v.bottom; }).length;
    const last = [...c.querySelectorAll('.work-history')].at(-1);
    return { open: h.getAttribute('aria-expanded') === 'true', at: +(r.top - v.top).toFixed(2), view: Math.round(v.height), rows, under: last ? Math.round(v.bottom - last.getBoundingClientRect().bottom) : null, gap: Math.max(0, Math.round(c.scrollHeight - c.clientHeight - c.scrollTop)), reading: c.hasAttribute('data-reading') }; })()`);
  const press = async () => {
    const [x, y] = await p.eval(`(() => { const b = ${head}.getBoundingClientRect(); return [b.left + Math.min(60, b.width / 2), b.top + b.height / 2]; })()`);
    if (touch) await p.tap(x, y);
    else await p.mouse(x, y);
    await sleep(600);
  };
  const shut = await look();
  await press();
  const open = await look();
  // A turn that has only begun: opened it fits, then its work outgrows the screen. Closed again, all that is
  // left ends within the screen, and the chat follows it as before (it used to stay behind with "Latest" showing).
  if (steps === 1) {
    for (let i = 0; i < 6; i++) { await wall({ phase: "step", n: 5 }); await sleep(300); }
    const grown = await look();
    await press();
    const again = { ...(await look()), latest: await p.eval(`!!document.querySelector('.pane.focused .jump-latest')`) };
    check(open.open && grown.gap > 60 && !again.open && again.gap <= 1 && !again.reading && !again.latest, `${label}: a turn opened when it had only begun, closed after it grew, goes on at its end`, { shut, open, grown, again });
    return;
  }
  const gave = shut.at - open.at;
  check(!shut.open && shut.at > (shut.view * 2) / 3 && open.open && open.rows >= 4 && gave > 0 && gave < 6 * (touch ? 36 : 28),
    `${label}: the running turn's line at the foot of the screen opens with its newest steps in view, and gives way for no more than those (${Math.round(gave)} px)`, { shut, open });
  // On a busy device the next row comes between the line's own scroll and that scroll's event. Room is made for it too
  // before it is drawn: the way back never shows, and the list goes up by the row alone (it used to leave the way back's
  // place empty under its last row).
  await p.eval(`(() => { const c = document.querySelector('.pane.focused .transcript'), end = c.querySelector('.transcript-end'), seen = window.between = { ways: 0, came: false };
    new MutationObserver((records) => { for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1 && n.matches('.jump-latest')) seen.ways++; }).observe(c.parentElement, { childList: true });
    c.addEventListener('scroll', () => { const d = document.createElement('div'); d.className = 'between'; d.style.height = '40px'; end.before(d); seen.came = true; }, { capture: true, once: true }); })()`);
  await wall({ phase: "step", n: 3 });
  await p.waitFor(`between.came`);
  await sleep(250);
  const between = await p.eval(`(() => { const c = document.querySelector('.pane.focused .transcript'), d = c.querySelector('.between'), under = Math.round(c.getBoundingClientRect().bottom - d.getBoundingClientRect().bottom); d.remove(); return { ways: between.ways, under }; })()`);
  check(!between.ways && between.under >= 0 && between.under <= 9, `${label}: a row that comes while the line goes up gets its room before it is drawn, and the way back never flashes`, between);
  const at = [];
  for (let i = 0; i < 12; i++) { await wall({ phase: "step", n: 3 }); await sleep(250); at.push(await look()); }
  // What is going on now is at the list's end: the line makes room for it until it is 16 px under the top, and stays there.
  check(rises(open.at, at.map((l) => l.at)) && at.slice(-2).every((l) => l.at < 17) && at.every((l) => l.at < 17 || (l.under >= 0 && l.under <= 9)), `${label}: …it goes up with the newest step in view until it is at the top, and stays there while the turn goes on`, { open: open.at, at: at.map((l) => [l.at, l.under]) });
  await press();
  const again = await look();
  check(!again.open && again.gap <= 1 && !again.reading, `${label}: …until a tap on it closes it, and the chat goes on at its end`, again);
}

run(async () => {
  for (const [label, w, h, touch] of [["phone", 412, 915, true], ["desktop", 1440, 900, false]]) {
    await mock("/__mock/reset");
    const p = await device(), c = await wsClient(`Fold close ${label}`);
    const rpc = async (m, a) => { const r = await c.rpc(m, a); if (r.error) throw Error(JSON.stringify(r.error)); return r.result; };
    await p.viewport(w, h, touch, touch ? 2.625 : 1);
    await signIn(p, `Fold close ${label}`);
    await p.theme("dark");
    const chat = await rpc("create_session", { title: "Fold close" });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${chat.id}', { pane: m.workspace.focused() }))`);
    await sleep(600);
    await rpc("send", { session_id: chat.id, content: [{ type: "text", text: WORK }] });
    await p.waitFor(`!!document.querySelector('.pane.focused .turn-fold.live .plan-heading')`, 60000);
    await sleep(1500);
    const state = (line = head) => p.eval(`__mod('lib/store.ts').then(m => { const h = ${line}, r = h.getBoundingClientRect(), t = h.closest('.transcript').getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { open: h.getAttribute('aria-expanded') === 'true', live: !!h.closest('.turn-fold.live'), y: Math.round(r.top), at: +(r.top - t.top).toFixed(2), onScreen: r.top >= t.top && r.bottom <= t.bottom,
        reachable: top === h || h.contains(top), lines: m.state.sessions['${chat.id}'].entries.length }; })`);
    const tap = async (line = head) => {
      const r = await p.eval(`(() => { const b = ${line}.getBoundingClientRect(); return { x: b.left + Math.min(60, b.width / 2), y: b.top + b.height / 2 }; })()`);
      if (touch) {
        await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: r.x, y: r.y }] });
        await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.x, y: r.y, button: "left", clickCount: 1 });
        await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.x, y: r.y, button: "left", clickCount: 1 });
      }
    };
    // The plan first: its own line opens it, a checklist in the order done, now, next, a segment per
    // step, and nothing of the work with it. What the agent does now stays said by the line under it.
    const shut = await state(planHead);
    check(shut.live && !shut.open && shut.onScreen, `${label}: the running turn's plan line is on screen, closed`, shut);
    await tap(planHead);
    await sleep(600);
    const plan = await state(planHead);
    check(plan.open && plan.y === shut.y, `${label}: one tap opens the plan where it is`, { shut, plan });
    const glance = await p.eval(`(() => {
      const rank = { done: 0, skipped: 0, in_progress: 1, blocked: 1, pending: 2 }, q = s => [...document.querySelectorAll('.pane.focused ' + s)];
      const stops = q('.plan-stop').map(e => e.dataset.state);
      return { stops, bar: q('.plan-bar i').map(e => e.dataset.state), ordered: stops.every((s, i) => !i || rank[stops[i - 1]] <= rank[s]),
        named: q('.plan-stop .step-name').every(e => e.textContent.trim() && e.getBoundingClientRect().width > 20), current: q('.plan-stop[aria-current="step"]').map(e => e.dataset.state),
        work: q('.work-history').length, now: q('.turn-fold-now').map(e => e.textContent) };
    })()`);
    check(glance.bar.length >= 3 && glance.bar.join() === glance.stops.join() && glance.current.join() === "in_progress",
      `${label}: under the opened plan line, one segment per step, the current one marked`, glance);
    check(glance.ordered && glance.named && glance.stops.at(-1) === "pending", `${label}: the steps read done, now, next from top to bottom`, glance.stops);
    check(!glance.work && glance.now.length === 1 && glance.now[0].length > 3, `${label}: opened, only the checklist, and under it the one line that says what the agent does`, glance);
    await p.shot(`${SHOTS}/fold-close-plan-${label}.png`);
    await tap(planHead);
    await sleep(600);
    const away = await state(planHead);
    check(!away.open && away.onScreen && (await p.eval(`!document.querySelector('.pane.focused .plan-list')`)), `${label}: one more tap on the same line closes the plan`, away);

    // Then the work, by the line that says what the agent does.
    const before = await state();
    await tap();
    await sleep(600);
    const opened = await state();
    // The turn goes on below the opened line: it gives way upward, and never leaves the screen.
    const seen = [];
    for (let i = 0; i < 8; i++) { seen.push(await state()); await sleep(500); }
    check(!before.open && opened.open && rises(before.at, [opened.at]), `${label}: one tap opens the work where it is or higher`, { before, opened });
    check(rises(opened.at, seen.map((s) => s.at)) && seen.every((s) => s.open && s.onScreen && s.reachable),
      `${label}: while the turn goes on, the opened line only goes up, stays on the screen and can be tapped`, seen.map((s) => s.at));
    check(seen.at(-1).lines > opened.lines, `${label}: …and the turn did go on meanwhile`, { from: opened.lines, to: seen.at(-1).lines });
    // Each step says in words what it did, or is the command as it was typed: never a bare tool name or a count.
    const steps = await p.eval(`(() => {
      const names = m => new Set(m.state.sessions['${chat.id}'].entries.flatMap(e => e.kind === 'assistant' ? e.content.filter(c => c.type === 'tool_call').map(c => c.name) : []));
      return __mod('lib/store.ts').then(m => ({ plan: !!document.querySelector('.pane.focused .plan-list'), groups: document.querySelectorAll('.pane.focused .item-fold ~ .item .steps').length,
        rows: [...document.querySelectorAll('.pane.focused .work-step .step-words')].map(e => ({ words: e.textContent, width: e.getBoundingClientRect().width, bare: names(m).has(e.textContent.trim()) })) }));
    })()`);
    check(steps.rows.length >= 6 && !steps.groups && !steps.plan && steps.rows.every((r) => !r.bare && r.width > 20 && /\p{L}{2}/u.test(r.words)),
      `${label}: every step is a row of its own that says in words what was done`, steps);
    await p.shot(`${SHOTS}/fold-close-open-${label}.png`);
    await tap();
    await sleep(600);
    const closed = await state();
    check(!closed.open && closed.onScreen, `${label}: one more tap on the same line closes it`, closed);
    await sleep(2500);
    const later = await state();
    check(!later.open, `${label}: …and it stays closed while the turn goes on`, later);
    await p.shot(`${SHOTS}/fold-close-closed-${label}.png`);
    await atTheFoot(p, label, touch);
    await atTheFoot(p, label, touch, 1);
    console.log("errors", p.errors);
    check(!p.errors.length, `${label}: no page errors`, p.errors);
    await p.close();
  }
  finish();
});
