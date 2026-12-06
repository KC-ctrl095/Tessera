// Finished turns fold: everything between the message and the answer becomes one quiet line
// ("Worked for 6m 40s · 9 steps · 1 failed") that opens into the turn as it was. The answer, what
// the agent shared, what waits on the user and what ended the turn stay in view. Also the goal bar:
// honest progress from the task ledger, a done state that steps aside, and its view (/goal).
// Desktop, phone (344 px cover screen) and Fold open, dark and light. ONLY=desktop-dark runs one.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const FOLD = "ses_f01d7e2a9b31"; // "Find why uploads time out": a long finished turn, a done goal
const PLAN = "ses_8c1f2a9d4e70"; // a goal half done: 2 of 5 steps, 2 of 3 checks verified
const open = (p, sid) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${sid}', { pane: m.workspace.focused() }))`);
const count = (p, sel) => p.eval(`document.querySelectorAll(${JSON.stringify(`.pane.focused ${sel}`)}).length`);
const text = (p, sel) => p.eval(`document.querySelector(${JSON.stringify(`.pane.focused ${sel}`)})?.textContent?.trim() ?? null`);
const rect = (p, sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(`.pane.focused ${sel}`)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom }; })()`);
const until = (p, expr, ms = 6000) => p.waitFor(expr, ms).then(() => true, () => false);
const frames = (p) => p.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

async function send(p, mobile, msg) {
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type(msg);
  if (mobile) await p.click(".pane.focused .send-btn");
  else await p.key("Enter", "Enter", 0, 13);
}

/** The fold rules, straight on lib/transcript.ts. */
async function rules(p) {
  const out = await p.eval(`__mod('lib/transcript.ts').then((m) => {
    const model = { provider: 'p', model: 'm' };
    const u = (seq, ts, text, author) => ({ seq, ts, kind: 'user', content: [{ type: 'text', text }], ...(author ? { author } : {}) });
    const a = (seq, ts, parts, extra = {}) => ({ seq, ts, kind: 'assistant', model, content: parts.map((x) => typeof x === 'string' ? { type: 'text', text: x } : x), stop: parts.some((x) => x.type === 'tool_call') ? 'tool_use' : 'stop', ...extra });
    const call = (id, name, args = {}) => ({ type: 'tool_call', id, name, arguments: args });
    const r = (seq, ts, id, name) => ({ seq, ts, kind: 'tool_result', call_id: id, tool: name, content: [{ type: 'text', text: 'ok' }], is_error: false });
    const derive = (es, running = false, opts = {}) => m.deriveItems(es, new m.ItemCache(), running, { fold: true, ...opts });
    const kinds = (items) => items.map((it) => it.k).join(',');
    const res = {};
    // A plain finished turn: one line, the answer, its footer.
    const basic = [u(1, 0, 'go'), a(2, 5000, ['Looking.', call('c1', 'bash')]), r(3, 9000, 'c1', 'bash'), a(4, 11000, [call('c2', 'read'), call('c3', 'grep')]), r(5, 12000, 'c2', 'read'), r(6, 12500, 'c3', 'grep'), a(7, 20000, ['The answer.'])];
    const b = derive(basic);
    res.basic = kinds(b);
    res.basicMs = b[1].ms;
    res.basicBody = kinds(b[1].body);
    res.basicRange = [b[1].from, b[1].to];
    // While it runs its work folds into a live line (tests/e2e/live-fold.mjs), what it said below it.
    res.running = derive(basic.slice(0, 6), true).map((it) => it.k + (it.live ? '*' : '')).join(',');
    // Without the option (copy response, older callers) nothing folds either.
    res.off = kinds(m.deriveItems(basic, new m.ItemCache(), false, {}));
    // A message mid-turn: the part before it is finished and folds, the live part doesn't.
    const steer = [u(1, 0, 'go'), a(2, 1000, ['On it.', call('c1', 'bash')]), r(3, 2000, 'c1', 'bash'), u(4, 2500, 'also this'), a(5, 3000, ['Sure.', call('c2', 'bash')])];
    res.steer = kinds(derive(steer, true));
    // Stopped with no final text: the last thing it said and the stop stay out.
    const stopped = [u(1, 0, 'go'), a(2, 1000, [call('c0', 'read')]), r(3, 1500, 'c0', 'read'), a(4, 2000, ['Running the tests now.', call('c1', 'bash')], { stop: 'aborted' }), r(5, 2100, 'c1', 'bash')];
    res.stopped = kinds(derive(stopped));
    // What the agent shared or showed, and a secure entry, stay out wherever they are.
    const shared = [u(1, 0, 'go'), a(2, 1000, [call('w1', 'whiteboard', { action: 'show', html: '<p>x</p>' }), call('f1', 'share_file', { path: 'a.txt' }), call('s1', 'save_secret', { action: 'save' }), call('b1', 'bash'), call('b2', 'bash')]), r(3, 1100, 'w1', 'whiteboard'), r(4, 1200, 'f1', 'share_file'), r(5, 1300, 's1', 'save_secret'), r(6, 1400, 'b1', 'bash'), r(7, 1500, 'b2', 'bash'), a(8, 2000, ['Done.'])];
    res.shared = kinds(derive(shared));
    // Helpers that reported on the way fold; one reporting after the answer is news and stays.
    const reports = [u(1, 0, 'go'), a(2, 1000, ['Started two helpers.']), u(3, 60000, '[Report from subagent "a" · 3 steps · 1 min · session s1] fine', 'subagent:s1'), a(4, 61000, ['Both done.']), u(5, 90000, '[Report from subagent "b" · 2 steps · 1 min · session s2] late', 'subagent:s2')];
    res.reports = kinds(derive(reports));
    // A memory note after a plain answer is news, not work: nothing to fold.
    res.noteAfter = kinds(derive([u(1, 0, 'go'), a(2, 3000, ['Here.']), { seq: 3, ts: 9000, kind: 'notice', level: 'info', text: 'Learned from this conversation — note: x' }]));
    // Idle time between runs (waiting for a helper) is not work.
    const idle = [u(1, 0, 'go'), a(2, 10000, ['Started a helper.']), u(3, 3600000, '[Report from subagent "a" · 1 step · 59 min · session s1] ok', 'subagent:s1'), a(4, 3605000, ['All set.'])];
    res.idleMs = derive(idle)[1].ms;
    // Channels keep their own grouping.
    res.channel = derive(basic, false, { collapseAll: true, speakers: true }).some((it) => it.k === 'fold');
    // Opened, a fold shows the turn exactly as it was without folding, in its order.
    const plain = m.deriveItems(basic, new m.ItemCache(), false, {}).map((it) => it.key);
    res.opened = JSON.stringify(m.openFolds(b, () => true).filter((it) => it.k !== 'fold').map((it) => it.key)) === JSON.stringify(plain);
    res.foldAt = m.foldAt(b, 5)?.key === b[1].key && m.foldAt(b, 1) === null;
    // The incremental deriver (finished prefix, live tail) agrees with a full pass.
    const d = new m.TranscriptDeriver();
    const all = [...basic, u(8, 30000, 'more'), a(9, 31000, ['Hm.', call('c9', 'bash')]), r(10, 32000, 'c9', 'bash')];
    let same = true;
    for (let n = 1; n <= all.length; n++) {
      const es = all.slice(0, n);
      for (const running of [true, false]) if (JSON.stringify(d.derive(es, running, { fold: true }, n)) !== JSON.stringify(derive(es, running))) same = false;
    }
    res.incremental = same;
    return res;
  })`);
  check(out.basic === "user,fold,text,turn", `rules: a finished turn is its message, one line, the answer and its footer (${out.basic})`);
  check(out.basicBody === "narr,steps,text,turn", `rules: …the line holds the turn as it was (${out.basicBody})`);
  check(out.basicMs === 20000, `rules: worked time is the turn's busy time (${out.basicMs} ms)`);
  check(out.basicRange[0] === 2 && out.basicRange[1] === 7, `rules: …and it covers entries 2 to 7 (${out.basicRange})`);
  check(out.running === "user,fold*,narr", `rules: a running turn folds into a live line (${out.running})`);
  check(!out.off.includes("fold"), `rules: without the option nothing folds (${out.off})`);
  check(out.steer.startsWith("user,fold,narr,turn,user,fold,") && out.steer.split("fold").length === 3, `rules: a message mid-turn ends the part before it; the part after it is the running one (${out.steer})`);
  check(out.stopped === "user,fold,narr,stop,turn", `rules: a stopped turn keeps its last words and the stop line (${out.stopped})`);
  check(out.shared === "user,fold,board,file,tool,text,turn", `rules: a whiteboard, a shared file and a secure entry stay in view, below the line and before the answer (${out.shared})`);
  check(out.reports === "user,fold,text,turn,report", `rules: helpers folded on the way, a later report stays (${out.reports})`);
  check(out.noteAfter === "user,text,notice,turn", `rules: a memory note after a plain answer leaves nothing to fold (${out.noteAfter})`);
  check(out.idleMs === 15000, `rules: an hour waiting for a helper isn't counted (${out.idleMs} ms)`);
  check(!out.channel, "rules: channels don't fold");
  check(out.opened, "rules: opened, the fold is the turn exactly as it was");
  check(out.foldAt, "rules: an entry inside a fold finds it");
  check(out.incremental, "rules: the live deriver agrees with a full pass at every step");
}

const DEVICES = [
  ["desktop", 1280, 860, false, 1],
  ["phone", 344, 780, true, 2],
  ["fold", 841, 701, true, 2],
];

run(async () => {
  await mock("/__mock/reset");
  let first = true;
  for (const [label, w, h, mobile, dpr] of DEVICES) {
    for (const theme of ["dark", "light"]) {
      const tag = `${label}-${theme}`;
      if (process.env.ONLY && process.env.ONLY !== tag) continue;
      await mock("/__mock/reset");
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Fold ${tag}`);
      await p.theme(theme);
      if (first) await rules(p);

      // ── a finished turn: one line, then the answer ──
      await open(p, FOLD);
      check(await until(p, `document.querySelector('.pane.focused .turn-fold-head')`), `${tag}: the finished turn shows its line`);
      await sleep(500);
      const sum = await text(p, ".turn-fold-head");
      check(sum === "Worked for 6m 40s · 9 steps · 1 failed", `${tag}: …saying how long, how many steps and what failed (${sum})`);
      check((await count(p, ".steps, .thinking, .learned, .compaction, .tool")) === 0, `${tag}: …and nothing of the work is drawn while folded`);
      check((await text(p, ".msg-assistant"))?.startsWith("Large uploads work now"), `${tag}: the answer is right below it`);
      check((await count(p, ".turn-foot")) === 1, `${tag}: …with its footer`);
      check((await count(p, ".turn-fold-now, [data-note-rail~=status]")) === 0, `${tag}: a finished turn has no status row`);
      const fold = await rect(p, ".turn-fold-head");
      const user = await rect(p, ".item-user");
      const answer = await rect(p, ".msg-assistant");
      check(fold && user && answer && fold.y > user.b && fold.b < answer.y, `${tag}: the line sits between the message and the answer`, { fold, user, answer });
      check(fold.h <= 34, `${tag}: …one quiet line (${Math.round(fold.h)} px)`);
      if (mobile) {
        const hit = await p.eval(`(() => { const e = document.querySelector('.pane.focused .turn-fold-head'); const a = getComputedStyle(e, '::after'); return a.content !== 'none' ? e.getBoundingClientRect().height + parseFloat(a.top) * -2 : 0; })()`);
        check(hit >= 44, `${tag}: …with a full-size target for a finger (${Math.round(hit)} px)`);
      }
      await p.shot(`${SHOTS}/fold-closed-${tag}.png`);

      // Opening puts every step back in its place, and the line stays where it was.
      await p.click(".pane.focused .turn-fold-head");
      await frames(p);
      await sleep(300);
      check((await p.eval(`document.querySelector('.pane.focused .turn-fold-head').getAttribute('aria-expanded')`)) === "true", `${tag}: the line opens`);
      check((await count(p, ".steps")) === 2 && (await count(p, ".compaction")) === 1 && (await count(p, ".learned")) === 1 && (await count(p, ".thinking")) === 1, `${tag}: …into the turn as it was (2 step groups, the compaction, the memory note, the reasoning)`);
      const after = await rect(p, ".turn-fold-head");
      check(Math.abs(after.y - fold.y) < 2, `${tag}: …without moving the line (${Math.round(after.y - fold.y)} px)`);
      const order = await p.eval(`(() => { const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > .item')]; const i = (sel) => rows.findIndex((r) => r.querySelector(sel)); return [i('.turn-fold'), i('.thinking'), i('.compaction'), i('.msg-assistant:not(.narr)')]; })()`);
      check(order[0] < order[1] && order[1] < order[2], `${tag}: …in order`, order);
      await p.shot(`${SHOTS}/fold-open-${tag}.png`);
      await p.click(".pane.focused .turn-fold-head");
      await frames(p);
      check((await count(p, ".steps, .compaction")) === 0, `${tag}: pressed again, it folds back`);

      // ── the goal bar: done, and it says so ──
      check(await until(p, `document.querySelector('.pane.focused .goal[data-phase="done"]')`), `${tag}: a finished goal shows as done`);
      check((await text(p, ".goal-line")) === "Done · all 2 checks met", `${tag}: …with how it was verified (${await text(p, ".goal-line")})`);
      check((await count(p, ".goal-count")) === 0, `${tag}: …and no step count to read`);
      const bar = await rect(p, ".goal-row");
      const comp = await rect(p, ".composer");
      check(bar && comp && bar.b <= comp.y + 1 && comp.y - bar.b <= 8 && bar.h <= 40, `${tag}: the bar sits right above the composer and stays small (${Math.round(bar?.h ?? 0)} px)`, { bar, comp });
      if (first) await p.shot(`${SHOTS}/goal-done-${tag}.png`);

      // ── a goal half done: honest progress, and the whole picture one press away ──
      await open(p, PLAN);
      check(await until(p, `document.querySelector('.pane.focused .goal[data-phase="paused"]')`), `${tag}: an idle unfinished goal shows as paused`);
      check((await text(p, ".goal-count")) === "2/5", `${tag}: …2 of 5 steps done (${await text(p, ".goal-count")})`);
      check((await text(p, ".goal-line")) === "Paused at: Import existing JSONL sessions on first start", `${tag}: …and where it stopped (${await text(p, ".goal-line")})`);
      const c0 = await rect(p, ".composer");
      await p.click(".pane.focused .goal-row");
      check(await until(p, `document.querySelector('.pane.focused .goal-view')`), `${tag}: pressing the bar opens its view`);
      await sleep(250);
      const view = await rect(p, ".goal-view");
      const c1 = await rect(p, ".composer");
      check(view && view.b <= (await rect(p, ".goal-row")).y + 1, `${tag}: …above the bar`, view);
      check(Math.abs(c0.y - c1.y) < 1, `${tag}: …without moving the composer`);
      check((await count(p, ".goal-view .plan-item")) === 5 && (await count(p, ".goal-view .plan-item.st-in_progress")) === 1, `${tag}: …listing every step and its status`);
      check((await count(p, ".goal-view .crit")) === 3 && (await text(p, ".goal-view .ledger-count")) === "2/3 verified", `${tag}: …each check and whether it was verified`);
      check((await text(p, ".goal-next")) === "Stopped at: step 3, Import existing JSONL sessions on first start", `${tag}: …and what is next (${await text(p, ".goal-next")})`);
      check((await count(p, ".goal-view .ledger-sec li")) && !(await p.eval(`document.querySelector('.pane.focused .goal-view').textContent.includes('rusqlite with the bundled feature')`)), `${tag}: decisions wait under More details`);
      await p.click(".pane.focused .goal-more");
      check(await until(p, `document.querySelector('.pane.focused .goal-view').textContent.includes('rusqlite with the bundled feature')`, 2000), `${tag}: …which opens them`);
      await p.shot(`${SHOTS}/goal-view-${tag}.png`);
      await p.key("Escape", "Escape", 0, 27);
      check(await until(p, `!document.querySelector('.pane.focused .goal-view')`, 2000), `${tag}: Escape puts the view away`);

      if (first) {
        // ── a done goal steps aside once the chat moves on; /goal still opens it ──
        await open(p, FOLD);
        await until(p, `document.querySelector('.pane.focused .goal[data-phase="done"]')`);
        await send(p, mobile, "Thanks, that's all");
        check(await until(p, `!document.querySelector('.pane.focused .goal')`, 15000), `${tag}: after the next message the finished goal steps aside`);
        await until(p, `!document.querySelector('.pane.focused .composer .send-btn.stop')`, 15000);
        await send(p, mobile, "/goal");
        check(await until(p, `document.querySelector('.pane.focused .goal-view')`, 3000), `${tag}: /goal alone opens the view anyway`);
        check((await text(p, ".goal-phase"))?.includes("Done"), `${tag}: …saying it is done`);
        await p.key("Escape", "Escape", 0, 27);
        check(await until(p, `!document.querySelector('.pane.focused .goal-view')`, 2000), `${tag}: …and Escape from the composer puts it away`);
        // A new goal after finished work starts clean: the old 4/4 is not its progress.
        await send(p, mobile, "/goal Ship the upload page");
        check(await until(p, `document.querySelector('.pane.focused .goal[data-phase="set"]')`, 4000), `${tag}: a new goal shows on its own`);
        check((await text(p, ".goal-text")) === "Ship the upload page" && (await count(p, ".goal-count")) === 0, `${tag}: …without the old plan's count`);
        await p.click(".pane.focused .goal-row");
        check(await until(p, `document.querySelector('.pane.focused .goal-view')`), `${tag}: …and opens its view`);
        const v = (await text(p, ".goal-view")) ?? "";
        check(v.includes("No plan yet.") && v.includes("4 finished steps from earlier work are in the archive."), `${tag}: …its view says there's no plan yet and where the old one went`, v);
        await p.shot(`${SHOTS}/goal-new-${tag}.png`);
        await p.click(".pane.focused .goal-clear");
        check(await until(p, `!document.querySelector('.pane.focused .goal')`, 4000), `${tag}: Clear goal in the view clears it`);

        // ── a live turn: its work in a live line while it runs, the same line once it's done ──
        await send(p, mobile, "run the tests please");
        check(await until(p, `document.querySelectorAll('.pane.focused .item-user').length === 3 && document.querySelector('.pane.focused .composer .send-btn.stop')`, 8000), `${tag}: a new turn runs`);
        check((await count(p, ".turn-fold:not(.live)")) === 2 && (await count(p, ".turn-fold.live")) === 1, `${tag}: …earlier turns stay folded and the running one has its live line (${await count(p, ".turn-fold")})`);
        check(await until(p, `document.querySelectorAll('.pane.focused .turn-fold:not(.live)').length === 3`, 20000), `${tag}: once it's done its line is a finished one`);
        const last = await p.eval(`[...document.querySelectorAll('.pane.focused .turn-fold-head')].at(-1).textContent`);
        check(/^Worked for \d+s · 1 step$/.test(last), `${tag}: …"Worked for … · 1 step" (${last})`);
        check((await count(p, ".turn-fold-now, [data-note-rail~=status]")) === 0, `${tag}: finishing removes the status row`);

        // A reader who opened the running turn and a card in it keeps both open when it ends, until they close it.
        await send(p, mobile, "run the tests once more");
        check(await until(p, `document.querySelectorAll('.pane.focused .item-user').length === 4 && document.querySelector('.pane.focused .send-btn.stop')`, 8000), `${tag}: another turn runs`);
        check(await until(p, `document.querySelector('.pane.focused .turn-fold.live:not([hidden]) .turn-fold-head, .pane.focused .item-fold:not([hidden]) .turn-fold.live .turn-fold-head')`, 10000), `${tag}: …its line shows`);
        await p.eval(`(() => { const h = document.querySelector('.pane.focused .turn-fold.live .turn-fold-head'); h.dataset.probe = 'kept'; h.click(); })()`);
        check(await until(p, `[...document.querySelectorAll('.pane.focused .tool-head')].length`, 10000), `${tag}: …opened, its step shows`);
        await p.eval(`[...document.querySelectorAll('.pane.focused .tool-head')].at(-1).click()`);
        await until(p, `!document.querySelector('.pane.focused .send-btn.stop')`, 20000);
        await sleep(400);
        const kept = (attr) => p.eval(`document.querySelector('.pane.focused .turn-fold-head[data-probe="kept"]')?.getAttribute('${attr}') ?? null`);
        check((await count(p, ".turn-fold.live")) === 0 && (await kept("aria-expanded")) === "true" && (await p.eval(`[...document.querySelectorAll('.pane.focused .tool-head')].at(-1)?.getAttribute('aria-expanded')`)) === "true", `${tag}: …so when it ends the same line stays open and so does the card`);
        await send(p, mobile, "thanks");
        await until(p, `!document.querySelector('.pane.focused .send-btn.stop')`, 20000);
        check((await kept("aria-expanded")) === "true", `${tag}: …after the next message too`);
        await p.eval(`document.querySelector('.pane.focused .turn-fold-head[data-probe="kept"]').click()`);
        await frames(p);
        check((await kept("aria-expanded")) === "false", `${tag}: …until it is closed`);

        // ── a jump into a folded turn opens it ──
        const pane = await p.eval(`__mod('lib/workspace.ts').then(m => m.workspace.focused())`);
        await p.eval(`__mod('lib/ui.ts').then(m => m.setJumpTarget({ sessionId: '${FOLD}', paneId: '${pane}', seq: 12 }))`);
        check(await until(p, `document.querySelector('.pane.focused .turn-fold-head[aria-expanded="true"]') && document.querySelector('.pane.focused .compaction')`, 6000), `${tag}: a search hit inside a folded turn opens it`);
      }
      console.log(tag, "errors", p.errors);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      first = false;
      await p.close();
    }
  }
  finish();
});
