// Commands that go on in the background (components/chat/Commands.tsx, lib/chatLine.ts, crates/core/src/engine/command_steps.rs):
// the chat's one line says them in its window, its header and the list, by one clock. The step goes on like a running one, can be
// stopped alone, and keeps how it ended: after a reload too, and when nobody looked.
import path from "node:path";
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const q = JSON.stringify;
/** Written for the agent, not for the person. */
const TOLD = /Started background job|to read output, wait, or kill/;
const here = (p) => p.eval(`(() => {
  const words = (e) => e?.textContent.replace(/\\s+/g, " ").trim() ?? "", seen = (e) => !!e.getClientRects().length;
  const pane = document.querySelector(".pane.focused"), all = (s) => [...pane?.querySelectorAll(s) ?? []].filter(seen);
  const head = pane?.querySelector(".pane-head .state-line"), row = document.querySelector(".sidebar:not(.drawer) .srow.active .state-line"), line = all(".turn-fold .work-head").at(-1);
  const at = (e) => { const m = words(e).match(/(?:(\\d+)m )?(\\d+)s/); return m ? 60 * (m[1] ?? 0) + +m[2] : -1; };
  return { head: words(head), kind: head?.dataset.state ?? "", row: words(row), line: words(line), at: [line, head, row].map(at), page: (pane?.querySelector(".transcript")?.innerText ?? "").replace(/\\s+/g, " "),
    steps: all(".work-step").map(words), bad: all(".step-failed").map(words), twice: all(".work-step").some((e) => (words(e.querySelector(".tool-head") ?? e.firstElementChild).match(/exit 3/g) ?? []).length > 1), stops: all(".stop-one").map((e) => { const r = e.getBoundingClientRect(); return { of: e.getAttribute("aria-label"), w: r.width, h: r.height, in: r.right <= innerWidth }; }) };
})()`);
/** What the page says once `ok` holds, or after a few seconds: the checks tell what is missing. */
async function once(p, ok, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const h = await here(p);
    if (ok(h) || Date.now() > end) return h;
    await sleep(80);
  }
}
const press = (p, sel) => p.eval(`(() => { const e = [...document.querySelectorAll(${q(`.pane.focused ${sel}`)})].filter((x) => x.getClientRects().length).at(-1); e?.click(); return !!e; })()`);
const rowOf = (p, title) => p.eval(`(() => { const r = [...document.querySelectorAll(".sidebar:not(.drawer) .srow")].find((x) => x.textContent.includes(${q(title)})), l = r?.querySelector(".state-line"); return { kind: l?.dataset.state ?? "", words: l?.querySelector(".state-words")?.textContent ?? "" }; })()`);

await run(async () => {
  const ws = await wsClient();
  const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  const chat = async (title, ...starts) => {
    const { id } = await rpc("mock_session", { title, entries: [{ kind: "user", text: "Hello" }, { kind: "assistant", text: "Hello!" }] });
    for (const start of starts) await rpc("mock_command", { session_id: id, start });
    return id;
  };
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p);
  const open = (id) => p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${q(id)}, { pane: m.workspace.focused() }))`);

  // ── the step that runs: the same words in every place and every frame, however quick the steps are ──
  const wall = (body) => mock("/__mock/live-wall", body);
  await open((await wall({ phase: "seed", id: "ses_quick_steps", title: "Quick steps", steps: 4, notes: 0 })).id);
  let h = await once(p, (x) => /^Running/.test(x.line) && x.at.every((t) => t >= 1));
  check(/^Running date/.test(h.line) && /^Running date/.test(h.head) && /^Running date/.test(h.row) && h.at.every((t) => t >= 1 && t < 20 && t === h.at[0]), "the step that runs has its own clock, the same in the line, the header and the list", h);
  await p.eval(`(() => {
    const film = window.__film = { seen: [], apart: [], paints: 0 }, read = (s) => document.querySelector(s)?.textContent.trim() ?? "";
    __paints(() => {
      const line = read('.pane.focused .turn-fold.live .turn-fold-now'), head = read('.pane.focused .pane-head .state-words'), row = read('.sidebar:not(.drawer) .srow.active .state-words');
      film.paints++;
      if (film.seen.at(-1) !== line) film.seen.push(line);
      if (line && (line !== head || line !== row)) film.apart.push([line, head, row]);
      return !line;
    });
  })()`);
  for (let i = 0; i < 4; i++) {
    await wall({ phase: "call" });
    await sleep(300);
    await wall({ phase: "step" });
    await sleep(300);
  }
  let film = await p.eval(`window.__film`);
  check(film.seen.length >= 4 && film.seen.every((w) => /^(Reading|Searching|Running|Writing|Editing) /.test(w)) && !film.apart.length && film.paints > 60, "between quick steps the words of the last one stay: nothing flickers, and no place says anything else in any frame", film);
  await wall({ phase: "answer", thinking: "The list covers eleven parts.", text: "Two repairs are really missing, and I can say which ones. ".repeat(6) });
  await once(p, (x) => /^Writing a reply/.test(x.line), 5000);
  await sleep(400);
  await wall({ phase: "finish" });
  await once(p, (x) => /^Worked/.test(x.line));
  film = await p.eval(`window.__film`);
  check(film.seen.slice(film.seen.indexOf("Writing a reply")).filter(Boolean).join() === "Writing a reply" && !film.apart.length, "once it writes its answer that is what every place says until the turn is over", film);

  // ── with a plan over the line ──
  const task = { goal: "Find out what is really missing", criteria: [], done_criteria: [], constraints: [], decisions: [], artifacts: [], notes: [], open_questions: [], updated_at: Date.now(),
    plan: [{ text: "Read the repairs", status: "done" }, { text: "Compare them with the parts list", status: "in_progress" }, { text: "Write down what is missing", status: "pending" }] };
  for (const [size, ...view] of [["mouse", 1440, 900], ["finger", 412, 915, true, 2.625]]) {
    await p.viewport(...view);
    await open((await wall({ phase: "seed", id: `ses_plan_${size}`, title: "With a plan", steps: 4, notes: 0, task })).id);
    await once(p, (x) => x.stops.length === 1);
    const off = await p.eval(`(() => { const mid = (s) => { const r = document.querySelector('.pane.focused .turn-fold:has(> .plan-block) > ' + s)?.getBoundingClientRect(); return r ? r.top + r.height / 2 : NaN; }; return mid('.stop-one') - mid('.work-head'); })()`);
    check(Math.abs(off) <= 1, `${size}: with a plan over it the stop stands at the end of its own line`, off);
    await p.shot(path.join(SHOTS, `commands-plan-${size}.png`));
  }
  await p.viewport(1440, 900);

  const one = await chat("Garden planner", { what: "Build the planner", ask: "Build it", output: "part 1 of 45\n", ago: 48_000 });
  await open(one);
  h = await once(p, (x) => /in the background/.test(x.line) && /in the background/.test(x.head) && x.at.every((t) => t >= 48));
  const SAYS = /^Build the planner.*\d+s.*in the background/;
  check(SAYS.test(h.line) && SAYS.test(h.head) && /^Build the planner/.test(h.row), "a command that goes on after the answer stays on the chat's line, in its window, its header and the list", h);
  check(h.at.every((t) => t >= 48 && t === h.at[0]), "all three count by one clock, from when it began", h.at);
  await p.shot(path.join(SHOTS, "commands-go-on.png"));
  const before = h.at[0];
  await sleep(2100);
  h = await here(p);
  check(h.at.every((t) => t >= before + 1 && t <= before + 4), "the clock goes on without the agent", [before, h.at]);
  check(h.stops.length === 1 && h.stops[0].of === "Stop Build the planner", "its line has one stop, named for it", h.stops);

  await press(p, ".turn-fold .work-head");
  await rpc("mock_command", { session_id: one, print: "part 2 of 45\n" });
  h = await once(p, (x) => /part 2 of 45/.test(x.page));
  check(/part 1 of 45.*part 2 of 45/.test(h.page), "the opened step prints on after the answer", h.steps);
  check(!TOLD.test(h.page), "nothing that was written for the agent is on the page", h.steps);
  for (const print of ["10%", "\r20%", "\r30%"]) await rpc("mock_command", { session_id: one, print });
  h = await once(p, (x) => /45 30%/.test(x.page));
  check(/part 2 of 45 30%/.test(h.page) && !/[12]0%/.test(h.page), "a progress bar that writes its line anew moves in its place", h.steps);
  await p.shot(path.join(SHOTS, "commands-go-on-open.png"));

  await rpc("mock_command", { session_id: one, end: { code: 3 } });
  h = await once(p, (x) => x.bad.includes("exit 3") && !/background/.test(x.line + x.head + x.row));
  check(h.bad.includes("exit 3") && !h.twice && !h.stops.length, "at its end the step says how it went, once, and its stop is gone", h);
  check(!/in the background/.test(h.line + h.row) && h.head.startsWith("Build the planner failed, exit 3"), "its header says how it went, and nothing counts on", h);
  await p.reload();
  await once(p, (x) => x.line);
  await press(p, ".turn-fold .work-head");
  h = await once(p, (x) => x.bad.includes("exit 3"));
  check(h.bad.includes("exit 3"), "after a reload the step still says it", h);
  await press(p, ".work-step .step-words");
  h = await once(p, (x) => /part 2 of 45/.test(x.page));
  check(/part 2 of 45/.test(h.page) && !TOLD.test(h.page), "and has all it printed, also what came after the answer", h.steps);

  const two = await chat("Two at once", { what: "Build the planner", ask: "Build and test it", ago: 72_000, answer: "" }, { what: "Run the tests", ago: 10_000 });
  await open(two);
  h = await once(p, (x) => /2 commands/.test(x.line) && /2 commands/.test(x.head));
  check(/^2 commands in the background/.test(h.line) && /^2 commands in the background/.test(h.head) && h.at.every((t) => t >= 71 && t === h.at[0]), "several are counted, with the time of the oldest", h);
  await press(p, ".turn-fold .work-head");
  h = await once(p, (x) => x.stops.length === 2);
  check(h.stops.length === 2, "opened, each has its own stop", h.stops);
  await press(p, `.stop-one[aria-label="Stop Run the tests"]`);
  h = await once(p, (x) => x.steps.some((s) => /stopped after/.test(s)) && x.stops.length === 1);
  check(h.steps.some((s) => /Run the tests.*stopped after \d+s/.test(s)) && h.stops.length === 1 && h.stops[0].of === "Stop Build the planner" && SAYS.test(h.head), "one can be stopped alone: it says so, and the other goes on", h);
  await p.shot(path.join(SHOTS, "commands-go-on-stopped.png"));

  // One of the turn at work: its step has what it printed. What the agent is told about the stop stands under "Details".
  const held = await chat("Modules"), PRINTED = /^(built module \d+\n)*built module \d+$/;
  await open(held);
  await rpc("mock_composer", { work: { session_id: held, on: "command" } });
  await once(p, (x) => x.stops.length === 1);
  await sleep(1500);
  await press(p, ".stop-one");
  await press(p, ".turn-fold .work-head");
  h = await once(p, (x) => x.steps.some((s) => /stopped after/.test(s)));
  const step = `[...document.querySelectorAll('.pane.focused .work-step .tool')].find((e) => /stopped after/.test(e.textContent))`;
  const work = (as) => p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('work', '${as}'))`);
  await work("open");
  await p.waitFor(`${step}?.querySelector('.tail')?.textContent.trim()`, 3000).catch(() => {});
  const last = await p.eval(`${step}?.querySelector('.tail')?.textContent.trim() ?? ''`);
  check(PRINTED.test(last), "the lines under a stopped command's row are what it printed", last);
  await work("line");
  await p.eval(`${step}.querySelector('.tool-head').click()`);
  await p.waitFor(`${step}.querySelector('.tool-body')`);
  await p.shot(path.join(SHOTS, "commands-stopped-output.png"));
  const [output, raw] = await p.eval(`(() => { const all = [...${step}.querySelectorAll('.tool-sec')], of = (w) => all.find((s) => s.querySelector('.tool-sec-head').textContent.startsWith(w))?.querySelector('pre')?.textContent ?? ''; return [of('Output'), of('Raw result')]; })()`);
  check(PRINTED.test(output), "…so is the output of its step", output);
  check(/^built module 1\n/.test(raw) && /\[killed · [\d.]+s\]\nStopped `job-/.test(raw) && /The user stopped this command/.test(raw), "all that the agent read of it is there for who asks", raw);
  await rpc("abort", { session_id: held });

  // Of a very long output the server keeps the two ends: what is missing is said, on the way there and in its place.
  const files = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `file-${String(from + i).padStart(6, "0")}-with-a-rather-long-name.txt`).join("\n");
  const cut = `${files(1, 246)}\n\n[… 767235 bytes / 19182 lines omitted …]\n\n${files(19428, 20000)}\n\n[Output truncated. Full output (800003 bytes) saved as artifact \`art_5c1\`; use recall with artifact="art_5c1" and offset/grep to see more.]`;
  await open((await wall({ phase: "seed", between: true, id: "ses_many_files", title: "Many files", ask: "What is there?", turn: [{ calls: [
    ["bash", { command: "ls", description: "List the files" }, undefined, { exit_code: 0, duration_ms: 100, stopped: false, job_id: null, cleanup_pending: false }, `${cut}\n[exit 0 · 0.1s]`],
    ["grep", { pattern: "file" }, undefined, undefined, cut]] }] })).id);
  await once(p, (x) => x.line);
  await press(p, ".turn-fold .work-head");
  await p.waitFor(`document.querySelectorAll('.pane.focused .work-step .tool-head').length === 2`);
  for (const [nth, what] of ["a command", "a search"].entries()) {
    const at = `[...document.querySelectorAll('.pane.focused .work-step .tool')][${nth}]`;
    await p.eval(`${at}.querySelector('.tool-head').click()`);
    await p.waitFor(`${at}.querySelector('.tool-body .link-btn')`);
    const says = await p.eval(`${at}.querySelector('.tool-body .link-btn').textContent`);
    check(says === "Show start and end (33k characters)", `${what}: the way to the rest says that it is only the start and the end`, says);
    await p.eval(`${at}.querySelector('.tool-body .link-btn').click()`);
    await sleep(200);
    const [text, raw] = await p.eval(`(() => { const of = (w) => [...${at}.querySelectorAll('.tool-sec')].find((s) => s.querySelector('.tool-sec-head').textContent.startsWith(w))?.querySelector('pre')?.textContent; return [of('Output'), of('Raw result') ?? '']; })()`);
    check(text === `${files(1, 246)}\n\n[… 19,182 lines left out …]\n\n${files(19428, 20000)}`, `${what}: in the gap it says how much is missing, and nothing is there for the agent`, text?.replace(/file-\d+-with-a-rather-long-name.txt\n/g, ""));
    if (!nth) check(raw.startsWith(cut), "…which is under Details, for who asks", raw.length);
    if (!nth) {
      await p.eval(`(() => { const e = ${at}.querySelectorAll('.tool-pre')[1]; e.scrollTop = e.scrollHeight * 0.3 - e.clientHeight / 2; })()`);
      await p.shot(path.join(SHOTS, "commands-both-ends.png"));
    }
  }

  const away = await chat("Seed list", { what: "Sort the seeds", ask: "Sort them", ago: 90_000 });
  await sleep(300);
  await rpc("mock_command", { session_id: away, end: { code: 0 } });
  let row;
  for (let i = 0; i < 40 && !/finished/.test(row?.words ?? ""); i++) { row = await rowOf(p, "Seed list"); await sleep(80); }
  check(/^Sort the seeds finished, 1m 3\ds$/.test(row.words) && row.kind === "done", "an end nobody looked at: the chat is new, and its row says how it went", row);

  await p.viewport(412, 915, true, 2.625);
  await p.reload();
  await open(two);
  h = await once(p, (x) => SAYS.test(x.line) && x.stops.length === 1);
  check(SAYS.test(h.line) && h.stops.length === 1 && h.stops.every((s) => s.w >= 44 && s.h >= 44 && s.in), "on a phone the line says the same, and its stop is a whole finger's target", { line: h.line, stops: h.stops });
  await p.shot(path.join(SHOTS, "commands-go-on-phone.png"));
  ws.close();
  finish();
});
