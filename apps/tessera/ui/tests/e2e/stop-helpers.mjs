// The menu's Stop says what it ends, working and waiting helpers with the agent, and does. When the message box's Stop
// cannot leave helpers running, the dialog lets the user choose. While the
// turn runs (its helper cards folded into its live line), the Helpers bar under
// the header lists every helper at work with a Stop of its own.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, unfold, wsClient } from "./cdp.mjs";
const SID = "ses_7d3a91e5c4b2";
const CLAUDE = "ses_cc4b2e81d9f3";
const api = (p, js) => p.eval(`__mod('lib/store.ts').then(m => ${js})`);
const open = (p, id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
const until = (p, expr, ms = 8000) => p.waitFor(expr, ms).then(() => true, () => false);
const ROWS = ".pane.focused .agents-bar .helper-row";
/** Opens the Helpers bar (it starts as one line of names). */
const openBar = async (p) => {
  if (!(await until(p, `document.querySelector('.pane.focused .agents-head')`, 25000))) return false;
  await p.eval(`document.querySelector('.pane.focused .agents-head[aria-expanded="false"]')?.click()`);
  return until(p, `document.querySelector(${JSON.stringify(ROWS)})`, 4000);
};

/** The bar's opened list: how many of its rows are in view whole, how much of it is out of view, and whether each button in view can be pressed. */
const rowsOf = (p) => p.eval(`(async () => {
  // As it is drawn: only with a frame the bar knows how high its tile is.
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const list = document.querySelector('.pane.focused .agents-rows'), box = list.getBoundingClientRect(), pane = list.closest('.pane').getBoundingClientRect();
  const rows = [...list.querySelectorAll('.helper-row')], whole = rows.filter((r) => { const b = r.getBoundingClientRect(); return b.top >= box.top - .5 && b.bottom <= box.bottom + .5; });
  const first = rows[0].getBoundingClientRect().height;
  return { rows: rows.length, whole: whole.length, hidden: getComputedStyle(list).overflowY === 'visible' ? 0 : Math.round(list.scrollHeight - list.clientHeight), part: (box.height % first) / first, of: list.closest('.agents-bar').getBoundingClientRect().height / pane.height,
    buttons: whole.map((r) => r.querySelectorAll('button').length),
    // While the bar settles a 44 px target can measure a hair under (43.99999).
    reached: whole.every((r) => [...r.querySelectorAll('button')].every((b) => { const at = b.getBoundingClientRect(); return at.height >= 43.99 && b.contains(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2)); })) };
})()`);

async function stopEverything(p) {
  const sel = await p.eval(`['.pane.focused .opts-btn', '.pane.focused .title-menu'].find(s => document.querySelector(s)?.getBoundingClientRect().width)`);
  await p.click(sel);
  const button = `[...document.querySelectorAll('.tile-opts .act-btn')].find(e => e.textContent.trim().startsWith('Stop agent'))`;
  await p.waitFor(button);
  return p.eval(`(() => { const b = ${button}, said = b.textContent.trim(); b.click(); return said; })()`);
}

run(async () => {
  for (const [label, w, h, mobile, dpr] of [["desktop", 1440, 900, false, 1], ["phone", 344, 760, true, 2.6], ["fold", 841, 701, true, 2.625]]) {
    for (const theme of ["dark", "light"]) {
      const tag = `${label}-${theme}`;
      await mock("/__mock/reset");
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Stop helpers ${label}`);
      await p.theme(theme);
      await open(p, SID);
      await sleep(900);
      await api(p, `m.api.setHelpers(2)`);
      await api(p, `m.api.send('${SID}', [{ type: 'text', text: 'delegate the reconnect research in parallel and wait' }])`);
      check(await openBar(p) && await until(p, `document.querySelectorAll(${JSON.stringify(ROWS)}).length === 3 && document.querySelectorAll(${JSON.stringify(`${ROWS}[data-status="waiting"]`)}).length === 1`, 25000), `${tag}: three native helpers, including one waiting`);
      check(await p.eval(`[...document.querySelectorAll(${JSON.stringify(ROWS)})].every((r) => r.querySelector('[aria-label^="Stop "]'))`), `${tag}: …each with its own Stop in the Helpers bar while the turn runs`);
      // The opened list has room for up to half of the tile: three rows are there whole, and nothing of them has to be looked for.
      const list = await rowsOf(p);
      check(list.rows === 3 && list.whole === 3 && !list.hidden && list.buttons.join() === '2,2,2' && list.reached, `${tag}: all three rows are in view whole, the waiting helper's Open and Stop too`, list);
      const snapshot = await api(p, `m.api.getSession('${SID}')`);
      const names = snapshot.children.map((i) => i.title.replace(/^↳ /, ""));
      check(snapshot.children.some((i) => i.helper_queued && i.status === "running" && i.steps === 0), `${tag}: a helper is waiting for a slot (queued, still running for older apps)`);
      await p.click(".pane.focused .send-btn.stop");
      const confirm = '[role="dialog"][aria-label="Stop everything?"]';
      check(await until(p, `document.querySelector(${JSON.stringify(confirm)})`), `${tag}: plain Stop asks before ending a synchronous helper batch`);
      const preserved = await api(p, `m.api.getSession('${SID}')`);
      check(preserved.children.filter(i => i.status === 'running' || i.status === 'awaiting_approval').length === 3, `${tag}: all three helpers keep working while the dialog is open`);
      await p.click(confirm + ' .btn-primary');
      const all = await stopEverything(p);
      check(all === 'Stop agent and 3 helpers', `${tag}: the menu says what it stops`, all);
      const stopped = `(() => { const c = [...document.querySelectorAll('.pane.focused .subagents .subagent')]; return ${JSON.stringify(names)}.every((n) => c.some((e) => e.querySelector('.subagent-name').textContent.includes(n) && e.querySelector('.subagent-activity').textContent === 'Stopped by you' && e.dataset.status === 'stopped' && !e.querySelector('[aria-label^="Stop"]'))); })()`;
      check(await until(p, `!document.querySelector('.pane.focused .send-btn.stop')`), `${tag}: the turn ends`);
      await unfold(p, '.pane.focused', { groups: true });
      check(names.length === 3 && await until(p, stopped), `${tag}: the cards of all three helpers say they were stopped`, names);
      check(await until(p, `!document.querySelector('.pane.focused .agents-bar')`), `${tag}: all native helpers stop`);
      if (await p.eval(`!!document.querySelector('.pane.focused .jump-latest')`)) await p.click('.pane.focused .jump-latest');
      await sleep(300);
      check(await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); return t.scrollWidth <= t.clientWidth + 1; })()`), `${tag}: no sideways transcript overflow`);
      await p.shot(`${SHOTS}/stop-helpers-native-${tag}.png`);
      const after = await api(p, `m.api.getSession('${SID}')`);
      check(!after.entries.some((e) => e.kind === "notice" && /Stopping this chat/.test(e.text)), `${tag}: no sentence about the helpers is written to the chat`);

      // One helper stopped from the bar: it alone stops, the chat and the other helpers go on.
      await api(p, `m.api.send('${SID}', [{ type: 'text', text: 'delegate the reconnect research in parallel and wait' }])`);
      check(await openBar(p) && await until(p, `document.querySelectorAll(${JSON.stringify(`${ROWS}[data-status="running"]`)}).length === 2`, 25000), `${tag}: again, two helpers working in the bar`);
      const one = await p.eval(`(() => { const r = document.querySelector(${JSON.stringify(`${ROWS}[data-status="running"]`)}); const b = r.querySelector('[aria-label^="Stop "]').getBoundingClientRect(); return { name: r.querySelector('.agent-name').textContent, x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
      if (mobile) await p.tap(one.x, one.y);
      else await p.eval(`document.querySelector(${JSON.stringify(`${ROWS}[data-status="running"]`)}).querySelector('[aria-label^="Stop "]').click()`);
      const alone = async () => {
        const s = await api(p, `m.api.getSession('${SID}')`);
        const kid = s.children.filter((i) => i.title.replace(/^↳ /, "") === one.name).at(-1);
        return { kid: kid?.status, chat: s.info.status, others: s.children.filter((i) => i !== kid && i.status === "running").length };
      };
      let st = await alone();
      for (let i = 0; i < 40 && st.kid === "running"; i++) { await sleep(150); st = await alone(); }
      check(st.kid !== "running" && st.chat === "running" && st.others >= 1, `${tag}: the bar's Stop stops that helper alone; the chat and the others keep working`, st);
      check(await until(p, `![...document.querySelectorAll(${JSON.stringify(ROWS)})].some((r) => r.querySelector('.agent-name').textContent === ${JSON.stringify(one.name)} && r.dataset.status === 'running')`, 4000) && await p.eval(`!!document.querySelector('.pane.focused .send-btn.stop')`), `${tag}: …it leaves the bar, the chat still offers Stop`);
      await stopEverything(p);
      check(await until(p, `!document.querySelector('.pane.focused .agents-bar')`), `${tag}: then Stop ends the rest`);

      // Claude's own watch-only helper ends with its parent too.
      await mock("/__mock/claude-code?state=ready");
      await open(p, CLAUDE);
      await sleep(700);
      await mock("/__mock/claude-helper");
      await api(p, `m.api.send('${CLAUDE}', [{ type: 'text', text: 'stream a long reply' }])`);
      check(await until(p, `document.querySelector('.pane.focused .send-btn.stop')`), `${tag}: Claude chat offers Stop`);
      await stopEverything(p);
      await until(p, `!document.querySelector('.pane.focused .send-btn.stop')`);
      await unfold(p, '.pane.focused', { groups: true });
      check(await until(p, `[...document.querySelectorAll('.pane.focused .subagents .subagent')].some((e) => e.textContent.includes('Check the backups') && e.querySelector('.subagent-activity').textContent === 'Stopped by you')`), `${tag}: the card of Claude's helper says it was stopped`);
      const cc = await api(p, `m.api.getSession('${CLAUDE}')`);
      check(cc.children[0]?.status === "interrupted", `${tag}: Claude helper is stopped too`);
      check(await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); return t.scrollWidth <= t.clientWidth + 1; })()`), `${tag}: no sideways overflow in the Claude chat either`);
      await p.shot(`${SHOTS}/stop-helpers-claude-${tag}.png`);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      await p.close();
    }
  }
  // Many of them: the list grows to half of the tile and no further, and a row cut through says that there is more.
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 344, 760, true], ["fold", 841, 701, true]]) {
    await mock("/__mock/reset");
    const wall = (body) => mock("/__mock/live-wall", body);
    const { id } = await wall({ phase: "seed", id: "ses_many_helpers", title: "Read every chapter", steps: 2 });
    for (let i = 1; i <= 16; i++) await wall({ phase: "seed", id: `ses_many_${i}`, title: `Read chapter ${i}`, task: `Read chapter ${i} and say what is missing.`, helper: true, parent: id, steps: 2 });
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2 : 1);
    await signIn(p, `Many helpers ${label}`);
    await p.theme("dark");
    await open(p, id);
    check(await openBar(p), `${label}: the bar of sixteen helpers opens`);
    await sleep(400);
    const list = await rowsOf(p);
    check(list.whole >= 6 && list.of <= .5 && list.of > .5 - 1.6 * 32 / h - .05 && list.hidden > 32 && list.part > .3 && list.part < .7, `${label}: many helpers take up to half of the tile, and the last row in view is cut through`, list);
    await p.shot(`${SHOTS}/stop-helpers-many-${label}.png`);
    await p.eval(`(() => { const l = document.querySelector('.pane.focused .agents-rows'); l.scrollTop = l.scrollHeight; return true; })()`);
    await sleep(300);
    check(await p.eval(`[...document.querySelectorAll(${JSON.stringify(ROWS)})].some((r) => { const b = r.getBoundingClientRect(), l = r.closest('.agents-rows').getBoundingClientRect(); return b.bottom <= l.bottom + .5 && b.bottom > l.bottom - 34; })`) && (await rowsOf(p)).reached, `${label}: …and scrolled to its end the last ones are whole, their buttons in reach`);
    await p.close();
  }
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 412, 880, true]]) {
    await mock("/__mock/reset");
    await mock("/__mock/claude-code?state=ready");
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2 : 1);
    await signIn(p, `Confirm Stop ${label}`);
    await p.theme("dark");
    await open(p, CLAUDE);
    await mock("/__mock/claude-helper");
    const c = await wsClient(`Confirm fixture ${label}`);
    const held = await c.rpc('mock_composer', { hold_step: CLAUDE });
    c.close();
    check(!held.error, `${label}: hold the Claude turn in flight`, held.error);
    const stop = '.pane.focused .send-btn.stop';
    const dialog = '[role="dialog"][aria-label="Stop everything?"]';
    await p.waitFor(`document.querySelector(${JSON.stringify(stop)})`);
    await p.click(stop);
    await p.waitFor(`document.querySelector(${JSON.stringify(dialog)})`);
    const body = await p.eval(`document.querySelector(${JSON.stringify(dialog + ' .dialog-text')}).textContent`);
    check(body === 'This also stops 1 helper in this chat.', `${label}: refused Stop names only the running helper`, body);
    check(!await p.eval(`document.body.textContent.includes('Could not stop')`), `${label}: no error toast`);
    check(await p.eval(`document.querySelector(${JSON.stringify(dialog + ' .btn-danger')}).textContent.trim() === 'Stop everything' && document.querySelector(${JSON.stringify(dialog + ' .btn-primary')}).textContent.trim() === 'Keep working'`), `${label}: the dialog offers both choices`);
    await p.shot(`${SHOTS}/stop-everything-${label}-dark.png`);
    await p.click(dialog + ' .btn-primary');
    const snapshot = () => api(p, `m.api.getSession('${CLAUDE}')`);
    const kept = await snapshot();
    check(kept.info.status === 'running' && kept.children[0]?.status === 'running', `${label}: Keep working keeps both running`);
    await p.click(stop);
    await p.waitFor(`document.querySelector(${JSON.stringify(dialog + ' .btn-danger')})`);
    await p.click(dialog + ' .btn-danger');
    check(await until(p, `!document.querySelector(${JSON.stringify(stop)})`), `${label}: confirming stops the turn`);
    check((await snapshot()).children[0]?.status === 'interrupted', `${label}: confirming stops the helper too`);
    await p.close();
  }
  // A current app on a server that does not know either new Stop request.
  await mock('/__mock/reset?legacy_queue=1');
  await mock('/__mock/claude-code?state=ready');
  const p = await device();
  await p.viewport(344, 760, true, 2.6);
  await signIn(p, 'New app with old server');
  await open(p, CLAUDE);
  check(!await api(p, '!!m.state.server?.scoped_stop'), 'old server advertises no scoped Stop');
  await mock('/__mock/claude-helper');
  const old = await wsClient('Old server fixture');
  await old.rpc('mock_composer', { hold_step: CLAUDE });
  const stop = '.pane.focused .send-btn.stop';
  await p.waitFor(`document.querySelector(${JSON.stringify(stop)})`);
  check((await old.rpc('abort_turn', { session_id: CLAUDE })).error?.code === 'not_found', 'old server does not know abort_turn');
  await p.click(stop);
  check(await until(p, `!document.querySelector(${JSON.stringify(stop)})`), 'the new app falls back to the working old Stop');
  check((await api(p, `m.api.getSession('${CLAUDE}')`)).children[0]?.status === 'interrupted', 'the old server stops the helper too');
  check(!await p.eval(`document.body.textContent.includes('Could not stop') || !!document.querySelector('[aria-label="Stop everything?"]')`), 'no refusal or confirmation on an old server');
  old.close();
  await p.close();

  // An old app uses the historical wire call even against a scoped server.
  await mock('/__mock/reset');
  await mock('/__mock/claude-code?state=ready');
  const legacy = await wsClient('Old app with new server');
  check((await legacy.rpc('hello', { client: 'legacy app', version: '0' })).result.scoped_stop === true, 'new server offers scoped Stop');
  await mock('/__mock/claude-helper');
  await legacy.rpc('mock_composer', { hold_step: CLAUDE });
  check(!(await legacy.rpc('abort', { session_id: CLAUDE })).error, 'an old app stops a coupled turn without stop_all_required');
  const stopped = (await legacy.rpc('get_session', { session_id: CLAUDE })).result;
  check(stopped.info.status === 'idle' && stopped.children[0]?.status === 'interrupted', 'old app Stop still stops both the chat and its helper');
  legacy.close();
  finish();
});
