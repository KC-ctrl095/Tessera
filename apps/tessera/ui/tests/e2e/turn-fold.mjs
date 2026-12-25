// Finished turns fold: everything between the message and the answer becomes one quiet line
// ("Done · 4 of 4 · 6m 40s · 2 files changed") that opens into the turn as it was. The
// answer, what the agent shared, what waits on the user and what ended the turn stay in view. The goal
// lives in that line (the bar above the composer is gone): honest progress from the task ledger, its
// checks and details one step deeper, and /goal opens it.
// Desktop, folded phone (344 px) and unfolded phone, dark and light. ONLY=desktop-dark runs one.
import { SHOTS, check, device, finish, mock, readEarlier, run, signIn, sleep } from "./cdp.mjs";
// The goal's details are one tap deeper: a line with each check's mark opens to them.
// (What was pressed gives way for what it opened, in 180 ms. Whoever presses next, presses what stands still.)
const openDetails = async (p) => { await p.eval(`document.querySelectorAll('.pane.focused .goal-summary[aria-expanded="false"]').forEach(b => b.click())`); await p.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))'); await sleep(300); };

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
    const basic = [u(1, 0, 'go'), a(2, 5000, ['Checking the manifest.', call('c1', 'bash')]), r(3, 9000, 'c1', 'bash'), a(4, 11000, [call('c2', 'read'), call('c3', 'grep')]), r(5, 12000, 'c2', 'read'), r(6, 12500, 'c3', 'grep'), a(7, 20000, ['The answer.'])];
    const b = derive(basic);
    res.basic = kinds(b);
    res.basicMs = b[1].ms;
    res.basicBody = kinds(b[1].body);
    res.basicRange = [b[1].from, b[1].to];
    // While it runs its work folds into a live line (tests/e2e/live-fold.mjs), what it said below it.
    const running = derive(basic.slice(0, 6), true);
    res.running = running.map((it) => it.k + (it.live ? '*' : '')).join(',');
    res.runningSaid = running.find((it) => it.k === 'fold')?.body.filter((it) => it.k === 'narr').map((it) => it.text).join(' | ');
    // Without the option (copy response, older callers) nothing folds either.
    res.off = kinds(m.deriveItems(basic, new m.ItemCache(), false, {}));
    // A message mid-turn: the part before it is finished and folds, the live part doesn't.
    const steer = [u(1, 0, 'go'), a(2, 1000, ['On it.', call('c1', 'bash')]), r(3, 2000, 'c1', 'bash'), u(4, 2500, 'also this'), a(5, 3000, ['Sure.', call('c2', 'bash')])];
    const steered = derive(steer, true);
    res.steer = kinds(steered);
    res.steerReply = steered.at(-2)?.text;
    res.steerSaid = steered.at(-1)?.body?.filter((it) => it.k === 'narr').map((it) => it.text).join(' | ');
    // Stopped with no final text: the last thing it said stays out. That it was stopped is said once, by the line.
    const stopped = [u(1, 0, 'go'), a(2, 1000, [call('c0', 'read')]), r(3, 1500, 'c0', 'read'), a(4, 2000, ['Running the tests now.', call('c1', 'bash')], { stop: 'aborted' }), r(5, 2100, 'c1', 'bash')];
    res.stopped = kinds(derive(stopped));
    res.stoppedLine = derive(stopped)[1].stopped === true;
    // What the agent shared or showed, and a login it asked for, stay out wherever they are. One it saved by itself is a step.
    const shared = [u(1, 0, 'go'), a(2, 1000, [call('w1', 'whiteboard', { action: 'show', html: '<p>x</p>' }), call('f1', 'share_file', { path: 'a.txt' }), call('s1', 'save_secret', { action: 'request' }), call('s2', 'save_secret', { action: 'save' }), call('b1', 'bash'), call('b2', 'bash')]), r(3, 1100, 'w1', 'whiteboard'), r(4, 1200, 'f1', 'share_file'), { ...r(5, 1300, 's1', 'save_secret'), details: { secret_entry: { name: 'NAS', title: 'Login of the NAS', kind: 'login' } } }, r(6, 1350, 's2', 'save_secret'), r(7, 1400, 'b1', 'bash'), r(8, 1500, 'b2', 'bash'), a(9, 2000, ['Done.'])];
    res.shared = kinds(derive(shared));
    // Helpers that reported on the way fold; one reporting after the answer is news and stays.
    const reports = [u(1, 0, 'go'), a(2, 1000, ['Started two helpers.', call('helper', 'agent')]), r(3, 1100, 'helper', 'agent'), u(4, 60000, '[Report from subagent "a" · 3 steps · 1 min · session s1] fine', 'subagent:s1'), a(5, 61000, ['Both done.']), u(6, 90000, '[Report from subagent "b" · 2 steps · 1 min · session s2] late', 'subagent:s2')];
    res.reports = kinds(derive(reports));
    const answered = [reports[0], a(2, 1000, ['The west entrance is open.']), ...reports.slice(3)];
    res.answered = kinds(derive(answered));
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
  // What it says while it works stays in the running turn (its latest words show under the line).
  check(out.running === "user,fold*" && out.runningSaid === "Checking the manifest.", `rules: a running turn folds into a live line that keeps what it said (${out.running}: ${out.runningSaid})`);
  check(!out.off.includes("fold"), `rules: without the option nothing folds (${out.off})`);
  check(out.steer === "user,fold,narr,turn,user,narr,fold" && out.steerReply === "Sure." && out.steerSaid === "", `rules: a message mid-turn ends the part before it; its answer stays under it, above the line of the running part (${out.steer}: ${out.steerReply} · ${out.steerSaid})`);
  check(out.stopped === "user,fold,narr,turn" && out.stoppedLine, `rules: a stopped turn keeps its last words, and its line is what says that it was stopped (${out.stopped})`);
  check(out.shared === "user,fold,board,file,login,text,turn", `rules: a whiteboard, a shared file and a login it asked for stay in view, below the line and before the answer (${out.shared})`);
  check(out.reports === "user,fold,text,report,turn", `rules: helpers folded on the way, a later report stays (${out.reports})`);
  check(out.answered === "user,fold,text,text,report,turn", `rules: a deliberate answer before a helper report also stays (${out.answered})`);
  check(out.noteAfter === "user,text,notice,turn", `rules: a memory note after a plain answer leaves nothing to fold (${out.noteAfter})`);
  check(out.idleMs === 15000, `rules: an hour waiting for a helper isn't counted (${out.idleMs} ms)`);
  check(!out.channel, "rules: channels don't fold");
  check(out.opened, "rules: opened, the fold is the turn exactly as it was");
  check(out.foldAt, "rules: an entry inside a fold finds it");
  check(out.incremental, "rules: the live deriver agrees with a full pass at every step");
}

/**
 * The first finished turn opened after the app starts: the part that draws its line loads with that very tap.
 * The turn opens under its line all the same, and the line stays where it was tapped.
 */
async function firstOpened(p, tag, mobile) {
  await open(p, "ses_first_opened");
  const line = `[...document.querySelectorAll('.pane.focused .turn-fold-head:not([hidden])')].at(-1)`;
  await until(p, `${line}?.textContent.includes('14 actions')`);
  await sleep(500);
  const at = () => p.eval(`(() => { const r = ${line}.getBoundingClientRect(); return { x: r.x + Math.min(60, r.width / 2), y: r.y, middle: r.y + r.height / 2, open: ${line}.getAttribute('aria-expanded') === 'true' }; })()`);
  const before = await at();
  await (mobile ? p.tap(before.x, before.middle) : p.mouse(before.x, before.middle));
  await until(p, `document.querySelectorAll('.pane.focused .work-step').length >= 14`);
  await sleep(300);
  const after = await at();
  check(!before.open && after.open && Math.abs(after.y - before.y) < 2, `${tag}: the first finished turn opened after the app starts opens under its line, which stays where it was tapped (${Math.round(after.y - before.y)} px)`, { before, after });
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
      await mock("/__mock/live-wall", { phase: "seed", id: "ses_first_opened", steps: 14, compaction: false, history: 2 });
      await mock("/__mock/live-wall", { phase: "finish" });
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Fold ${tag}`);
      await p.theme(theme);
      if (first) await rules(p);
      await firstOpened(p, tag, mobile);

      // ── a finished turn: one line, then the answer ──
      await open(p, FOLD);
      // The line is drawn by the turn's own part, which loads on demand: wait for its words.
      check(await until(p, `document.querySelector('.pane.focused .turn-fold-head .turn-fold-sum')`), `${tag}: the finished turn shows its line`);
      await sleep(500);
      const sum = await text(p, ".turn-fold-head .turn-fold-words");
      check(sum === "Done · 4 of 4 · 6m 40s · 2 files changed", `${tag}: …saying the plan's count, how long and what came out of it, not what failed on the way (${sum})`);
      check((await count(p, ".steps, .thinking, .learned, .compaction, .tool")) === 0, `${tag}: …and nothing of the work is drawn while folded`);
      check((await text(p, ".msg-assistant"))?.startsWith("Large uploads work now"), `${tag}: the answer is right below it`);
      check((await count(p, ".turn-foot")) === 1, `${tag}: …with its footer`);
      check((await count(p, ".turn-fold-now")) === 0, `${tag}: a finished turn has no status row`);
      const fold = await rect(p, ".turn-fold-head");
      const user = await rect(p, ".item-user");
      const answer = await rect(p, ".msg-assistant");
      check(fold && user && answer && fold.y > user.b && fold.b < answer.y, `${tag}: the line sits between the message and the answer`, { fold, user, answer });
      // The same line as the running turn's action, its words on one line: 38 px, a finger's 44 px on touch screens.
      const words = await rect(p, ".turn-fold-head .turn-fold-sum");
      const coarse = await p.eval(`matchMedia('(pointer: coarse)').matches`);
      check(fold.h <= (coarse ? 44.5 : 38) && words.h <= 24, `${tag}: …one quiet line (${Math.round(fold.h)} px, words ${Math.round(words.h)} px)`);
      if (mobile) {
        // The line's own box, or a hit layer around a smaller one.
        const hit = await p.eval(`(() => { const e = document.querySelector('.pane.focused .turn-fold-head'), h = e.getBoundingClientRect().height, a = getComputedStyle(e, '::after'); return Math.max(h, a.content !== 'none' ? h + parseFloat(a.top) * -2 : 0); })()`);
        check(hit >= 44, `${tag}: …with a full-size target for a finger (${Math.round(hit)} px)`);
      }
      await p.shot(`${SHOTS}/fold-closed-${tag}.png`);

      // Opening puts every step back in its place, and the line stays where it was.
      await p.click(".pane.focused .turn-fold-head");
      await frames(p);
      await sleep(300);
      check((await p.eval(`document.querySelector('.pane.focused .turn-fold-head').getAttribute('aria-expanded')`)) === "true", `${tag}: the line opens`);
      const after = await rect(p, ".turn-fold-head");
      check(Math.abs(after.y - fold.y) < 2, `${tag}: …without moving the line (${Math.round(after.y - fold.y)} px)`);
      // The plan's steps first, then everything the turn said and did, a row each.
      check((await count(p, ".plan-stop")) === 4 && (await count(p, '.plan-stop[data-state="done"]')) === 4, `${tag}: …into its plan, every step ticked (${await count(p, ".plan-stop")})`);
      const rows = await p.eval(`[...document.querySelectorAll('.pane.focused .work-step')].map(e => e.querySelector('.step-words, .thinking-preview, .compaction-label, .learned-label')?.textContent ?? '')`);
      check(rows.length >= 6 && rows.every(Boolean) && (await count(p, ".steps")) === 0, `${tag}: …and every step it took is a row in words`, rows);
      check((await count(p, ".compaction")) === 1 && (await count(p, ".learned")) === 1 && (await count(p, ".work-step .thinking")) === 1, `${tag}: …with the compaction, the memory note and the reasoning in their places`, { compaction: await count(p, ".compaction"), learned: await count(p, ".learned"), thinking: await count(p, ".thinking") });
      // The work opens inside the turn's own row: check document order, line first and the answer last.
      const order = await p.eval(`(() => { const q = (sel) => document.querySelector('.pane.focused ' + sel); const els = [q('.turn-fold-head'), q('.thinking'), q('.compaction'), [...document.querySelectorAll('.pane.focused .msg-assistant:not(.narr)')].at(-1)]; return els.map((e, i) => !!e && (i === 0 || !!(els[i - 1]?.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING))); })()`);
      check(order.every(Boolean), `${tag}: …in order, the answer after it`, order);
      await p.shot(`${SHOTS}/fold-open-${tag}.png`);
      await p.click(".pane.focused .turn-fold-head");
      await frames(p);
      check((await count(p, ".work-step, .compaction")) === 0, `${tag}: pressed again, it folds back`);

      // ── the goal in its line: done, and it says so ──
      check((await p.eval(`document.querySelector('.pane.focused .turn-fold-head .plan-mark')?.getAttribute('aria-label')`)) === "Done" && (await count(p, ".turn-fold-head .plan-mark")) === 1 && (await count(p, ".plan-stop")) === 0, `${tag}: a finished goal shows as done, one mark and no step marks while folded`);
      await p.click(".pane.focused .turn-fold-head");
      await frames(p);
      await openDetails(p);
      const verified = await p.eval(`[...document.querySelectorAll('.pane.focused .goal-details .plan-check .plan-mark')].map(e => e.getAttribute('aria-label'))`);
      check(verified.length === 2 && verified.every(v => v === "Passed"), `${tag}: …opened, with how it was verified`, verified);
      check((await count(p, ".goal-row, .goal-strip, .goal-view")) === 0, `${tag}: …in the conversation, not in a bar above the composer`);
      if (first) await p.shot(`${SHOTS}/goal-done-${tag}.png`);
      await p.click(".pane.focused .turn-fold-head");
      await frames(p);

      // ── a goal half done: honest progress, and the whole picture one press away ──
      await open(p, PLAN);
      // The goal's line: a finished turn's summary with the goal's mark, or the heading of the turn being read.
      const goalLine = ".turn-fold-head:is(:has(> .work-mark > .plan-mark), .plan-heading)";
      check(await until(p, `document.querySelector('.pane.focused ${goalLine} .plan-mark')?.getAttribute('aria-label') === 'Paused'`), `${tag}: an idle unfinished goal shows as paused`);
      check((await count(p, ".plan-stop")) === 0, `${tag}: …without step marks cutting into the conversation`);
      const paused = await text(p, `${goalLine} .turn-fold-sum`);
      check(/^Worked for \d+m( \d+s)? · 2 of 5 done$/.test(paused), `${tag}: …and how far it got in the time (${paused})`);
      check(!(await p.eval(`document.querySelector('.pane.focused .transcript').textContent.includes('rusqlite with the bundled feature')`)), `${tag}: decisions wait one step deeper`);
      // A following chat puts a programmatic scroll back at its end: scroll away like a reader first.
      await readEarlier(p);
      await p.eval(`document.querySelector('.pane.focused ${goalLine}').scrollIntoView({ block: 'center' })`);
      await sleep(200);
      const c0 = await rect(p, ".composer");
      const l0 = await rect(p, goalLine);
      await p.click(`.pane.focused ${goalLine}`);
      check(await until(p, `document.querySelector('.pane.focused ${goalLine}').getAttribute('aria-expanded') === 'true' && document.querySelector('.pane.focused .goal-details')`), `${tag}: pressing the line opens the plan in place`);
      await sleep(250);
      const c1 = await rect(p, ".composer");
      const l1 = await rect(p, goalLine);
      check(Math.abs(c0.y - c1.y) < 1 && Math.abs(l0.y - l1.y) < 2, `${tag}: …without moving the composer or the line`, { c0, c1, l0, l1 });
      const planned = await p.eval(`[...document.querySelectorAll('.pane.focused .plan-stop')].map(e => e.dataset.state)`);
      check(planned.length === 5 && planned.filter(s => s === "done").length === 2, `${tag}: …all five steps, two of them done`, planned);
      await openDetails(p);
      const crit = await p.eval(`[...document.querySelectorAll('.pane.focused .goal-details .plan-check .plan-mark')].map(e => e.getAttribute('aria-label'))`);
      check(crit.length === 3 && crit.filter(c => c === "Passed").length === 2, `${tag}: …each check and whether it was verified`, crit);
      const stoppedAt = await p.eval(`[...document.querySelectorAll('.pane.focused .plan-stop')].find(e => e.querySelector('.step-name')?.textContent === 'Import existing JSONL sessions on first start')?.dataset.state ?? null`);
      check(stoppedAt && stoppedAt !== "done", `${tag}: …the step where it stopped is not marked done (${stoppedAt})`);
      check(await p.eval(`document.querySelector('.pane.focused .goal-details').textContent.includes('rusqlite with the bundled feature')`), `${tag}: …and the decisions are there`);
      await p.shot(`${SHOTS}/goal-view-${tag}.png`);
      await p.click(`.pane.focused ${goalLine}`);
      check(await until(p, `!document.querySelector('.pane.focused .goal-details')`, 2000), `${tag}: pressing the line again puts the plan away`);

      if (first) {
        // ── a done goal stays with the turn that finished it once the chat moves on; /goal still opens it ──
        await open(p, FOLD);
        await until(p, `document.querySelector('.pane.focused ${goalLine} .plan-mark')?.getAttribute('aria-label') === 'Done'`);
        const lines = `[...document.querySelectorAll('.pane.focused .turn-fold-head:not([hidden])')]`, before = await p.eval(`${lines}.length`);
        await send(p, mobile, "Thanks, that's all");
        // Over is what has begun: until its own line stands there the chat is still at rest.
        await until(p, `${lines}.length > ${before} && !document.querySelector('.pane.focused .composer .send-btn.stop')`, 15000);
        const heads = await p.eval(`${lines}.map(h => h.textContent)`);
        check(heads.filter(h => h.includes("Done · 4 of 4 · 6m 40s")).length === 1 && !heads.at(-1).includes("4 of 4"), `${tag}: after the next message the finished goal stays in its own turn, not the new one`, heads);
        await send(p, mobile, "/goal");
        check(await until(p, `document.querySelector('.pane.focused ${goalLine}[aria-expanded="true"]') && document.querySelector('.pane.focused .goal-details')`, 3000), `${tag}: /goal alone opens the finished plan anyway`);
        // The keyboard moves to the line a frame after it opens (Transcript's goal action).
        check(await until(p, `document.activeElement === document.querySelector('.pane.focused ${goalLine}[aria-expanded="true"]') && document.querySelector('.pane.focused ${goalLine} .plan-mark').getAttribute('aria-label') === 'Done'`, 2000), `${tag}: …saying it is done, with the keyboard on its line`);
        await p.click(`.pane.focused ${goalLine}[aria-expanded="true"]`);
        check(await until(p, `!document.querySelector('.pane.focused .goal-details')`, 2000), `${tag}: …and its line puts it away again`);
        // A new goal after finished work starts clean: the old 4/4 is not its progress.
        await send(p, mobile, "/goal Ship the upload page");
        // It starts a turn, and its message names it. Asked for by name it opens there, in the turn it started.
        const turnNow = `[...document.querySelectorAll('.pane.focused .turn-fold')].at(-1)`;
        const named = () => p.eval(`[...document.querySelectorAll('.pane.focused :is(.msg-user, .plan-goal)')].map(e => e.innerText.replace(/\\s+/g, ' ').trim()).filter(t => t.includes('Ship the upload page'))`);
        const noted = await until(p, `[...document.querySelectorAll('.pane.focused .bubble')].at(-1)?.innerText.trim() === 'Goal\\nShip the upload page'`, 4000);
        await until(p, `document.querySelector('.pane.focused .composer .send-btn.stop')`, 4000);
        await until(p, `!document.querySelector('.pane.focused .composer .send-btn.stop')`, 30000);
        check(noted && (await named()).length === 1, `${tag}: a new goal shows on its own, named once`, await named());
        await send(p, mobile, "/goal");
        check(await until(p, `${turnNow}.querySelector('.plan-goal')?.textContent === 'Ship the upload page' && ${turnNow}.querySelector('.goal-details') && [...document.querySelectorAll('.pane.focused .bubble')].at(-1).compareDocumentPosition(${turnNow}) & 4`), `${tag}: …and opens in place, in the turn it started`);
        check(await p.eval(`!${turnNow}.querySelector('.plan-progress') && !${turnNow}.textContent.includes('4 of 4')`), `${tag}: …without the old plan's count`);
        await openDetails(p);
        const v = (await text(p, ".goal-details")) ?? "";
        check((await count(p, ".plan-stop")) === 0 && v.includes("4 earlier steps in the archive"), `${tag}: …with no steps yet and where the old ones went`, v);
        await p.shot(`${SHOTS}/goal-new-${tag}.png`);
        await p.eval(`[...document.querySelectorAll('.pane.focused .goal-actions button')].find(b => b.textContent === 'End this goal').click()`);
        check(await until(p, `![...document.querySelectorAll('.pane.focused .plan-goal')].some(e => e.textContent === 'Ship the upload page') && !document.querySelector('.pane.focused .goal-details')`, 4000), `${tag}: End this goal in the plan clears it`);

        // ── a live turn without a plan: one line at its head while it runs, the same line once it ends ──
        await send(p, mobile, "run the tests please");
        check(await until(p, `document.querySelectorAll('.pane.focused .item-user').length === 4 && document.querySelector('.pane.focused .composer .send-btn.stop')`, 8000), `${tag}: a new turn runs`);
        check(await until(p, `document.querySelectorAll('.pane.focused .turn-fold.live').length === 1 && document.querySelector('.pane.focused .turn-fold.live .work-head')`, 8000) && (await count(p, ".turn-fold:not(.live)")) >= 2, `${tag}: …earlier turns stay folded and the running one has its line at its head (${await count(p, ".turn-fold")})`);
        check(await until(p, `!document.querySelector('.pane.focused .turn-fold.live') && !document.querySelector('.pane.focused .send-btn.stop')`, 20000), `${tag}: once it's done its line is a finished one`);
        await sleep(400);
        const last = await p.eval(`[...document.querySelectorAll('.pane.focused .turn-fold-head:not([hidden])')].at(-1)?.textContent ?? ''`);
        check(/^Worked for \d+s · 1 action$/.test(last), `${tag}: …"Worked for … · 1 action" (${last})`);
        check((await count(p, ".turn-fold-now")) === 0, `${tag}: finishing removes the status row`);

        // A reader who opened the running turn and a card in it keeps both open when it ends, until they close it.
        await send(p, mobile, "run the tests once more");
        check(await until(p, `document.querySelectorAll('.pane.focused .item-user').length === 5 && document.querySelector('.pane.focused .send-btn.stop')`, 8000), `${tag}: another turn runs`);
        check(await until(p, `document.querySelector('.pane.focused .turn-fold.live .work-head')`, 10000), `${tag}: …its line shows at its head`);
        await p.eval(`document.querySelector('.pane.focused .turn-fold.live .work-head').click()`);
        // A step that arrives in work the reader opened is one row in words, like those before it.
        const step = `[...document.querySelectorAll('.pane.focused .item-fold:has(.turn-fold.open) ~ .work-step .tool-head')].at(-1)`;
        check(await until(p, `${step}`, 10000), `${tag}: …opened, its step shows`);
        check(await p.eval(`${step}?.getAttribute('aria-expanded') === 'false' && ${step}?.querySelector('.step-words')?.getBoundingClientRect().width > 20`), `${tag}: a new step arrives as one line in words`);
        await p.eval(`${step}.click()`);
        check(await until(p, `${step}?.closest('.tool')?.querySelector('.tool-body')`, 4000), `${tag}: …and opens to its card`);
        await until(p, `!document.querySelector('.pane.focused .send-btn.stop')`, 20000);
        await sleep(400);
        // The same line says it worked, still open; follow the turn by its message.
        const turn = `(() => { let n = [...document.querySelectorAll('.pane.focused .item-user')].find(u => u.textContent.includes('run the tests once more'))?.nextElementSibling; while (n && !n.matches('.item-fold')) n = n.nextElementSibling; return n; })()`;
        const head = `${turn}?.querySelector('.turn-fold-head:not([hidden])')`;
        const kept = () => p.eval(`${turn}?.querySelector('.turn-fold')?.classList.contains('open') && ${head}?.getAttribute('aria-expanded') === 'true'`);
        check((await count(p, ".turn-fold.live")) === 0 && await kept() && (await p.eval(`[...document.querySelectorAll('.pane.focused .tool-head')].at(-1)?.getAttribute('aria-expanded')`)) === "true", `${tag}: …so when it ends the turn stays open and so does the card`);
        await send(p, mobile, "thanks");
        await until(p, `!document.querySelector('.pane.focused .send-btn.stop')`, 20000);
        check(await kept(), `${tag}: …after the next message too`);
        await p.eval(`${head}.click()`);
        await frames(p);
        check(!(await kept()) && (await p.eval(`${head}?.getAttribute('aria-expanded')`)) === "false", `${tag}: …until it is closed`);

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
