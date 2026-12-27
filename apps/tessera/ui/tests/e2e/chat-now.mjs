// What every chat is doing, on one line, the same in the list, the tabs and on the phone (lib/chatState.ts,
// components/StateLine.tsx): twelve chats of which five work. Then one chat in every state there is: its own window
// says it once, in the list's words, and leads to it. Which words: tests/chat-state.test.mjs, tests/turn-state.test.mjs
// and crates/core/src/engine/chat_now.rs.
import { SHOTS, check, device, finish, mock, readEarlier, run, signIn, sleep, wsClient, zoneAt } from "./cdp.mjs";

const q = JSON.stringify;
const MIN = 60_000, HOUR = 60 * MIN;
/** What works says for how long it does just that, by the second. Under a minute that is written "~" here: it is another number every time. */
const still = (line) => line.replace(/\|\d+s$/, "|~");
const is = (want, got) => want instanceof RegExp ? want.test(got) : typeof want === "function" ? want(got) : got === want;
const clockOf = (line) => /(?:\d+[hm] )?\d+[ms]$/.exec(line)?.[0];
/** What can be read on a line. What goes with the words falls out of sight where both have no room. */
const READ = `(line) => { const seen = (s) => { const e = line?.querySelector(s), b = e?.getClientRects()[0]; return b && b.top < line.getBoundingClientRect().bottom - 1 ? e : undefined; }, w = seen('.state-words');
  return { kind: line?.dataset.state, words: w?.textContent, more: seen('.state-more')?.textContent, since: seen('.state-since')?.textContent, cut: !!w && w.scrollWidth > w.clientWidth, wide: w?.clientWidth }; }`;
/** Half a question beside "and 1 more" says less than the question. How far a chat is may stand beside a long line's beginning. */
const whole = (l) => !l.cut || !l.more || (l.kind === "working" && l.wide > 90);
/** name → what the server says of it at `T`, and the line it must have: sign, words, what goes with them, how long. */
const chatsAt = (T, need = (kind, what, ago) => ({ kind, what, since: T - ago })) => [
  ["Refactor the session store", { status: "running", now: { doing: "Moving the old files over", far: [3, 7], since: T - 12.5 * MIN } }, ["tess", "Moving the old files over", "3 of 7", /^12m \d+s$/]],
  ["Trip to Lisbon", {}],
  ["Clean up the backup disk", { status: "awaiting_approval", now: { needs: [need("approval", "Delete 2 folders?", 4.5 * MIN), need("question", "Which disk first?", MIN)], doing: "Looking at what is old", since: T - 20 * MIN } }, ["sq-approval", "Delete 2 folders?", "and 1 more", "4m"]],
  ["Kitchen lights", { status: "running", now: { since: T - 5_000 } }, ["tess", "Working", undefined, /^\d+s$/]],
  ["Quarterly report", { status: "running", now: { doing: "Comparing the numbers of all twelve regions with the ones from last year", since: T - (HOUR + 5.5 * MIN) } }, ["tess", /^Comparing the numbers/, undefined, "1h 5m"]],
  ["Tomato seedlings", { preview: "Keep them at 20 degrees until the first real leaves." }, ["sq-new", "Keep them at 20 degrees until the first real leaves.", undefined, /^\d+:\d\d [AP]M$/], true],
  ["Garage door sensor", { status: "error", now: { stopped: "Gemma 4 can't be reached", helps: "Try again" } }, ["sq-error", "Gemma 4 can't be reached", /^(undefined|Try again)$/, "3m ago"], true],
  ["Reading list", {}],
  ["Compare insurance offers", { status: "running", now: { waits: "Waiting for 3 helpers", doing: "Starting a helper", since: T - 8.5 * MIN } }, ["sq-pending", "Waiting for 3 helpers", undefined, "8m"]],
  ["Photo album of the trip", { status: "running", now: { doing: "Reading files", since: T - 2.5 * MIN } }, ["tess", "Reading files", undefined, /^2m \d+s$/]],
  ["Birthday cake", {}],
  ["Fix the printer", {}],
];
// ── the chat's own window ──
const wall = (body) => mock("/__mock/live-wall", body);
const TITLE = "Check the chapters against the parts list", BUSY = "Claude Sonnet 5.5 is busy";
/** What the chat in front says of itself, "sign|words|what goes with them|how long": its row in the list, its header, the line over its
 *  message box. Then its turn's own line, "words|step|clock", what the bar of the plan right above that says, what else can be read, and what
 *  the tab over it says. */
const here = (p) => p.eval(`(() => {
  const read = ${READ}, pane = document.querySelector('.pane.focused'), page = pane.querySelector('.transcript'), t = page.getBoundingClientRect();
  const foot = t.bottom - (pane.querySelector('.jump-latest') ? 44 + (parseFloat(getComputedStyle(page).getPropertyValue('--status')) || 0) : 0);
  const inView = (e) => { const r = e?.getBoundingClientRect(); return !!r?.height && r.top >= t.top - 1 && r.bottom <= foot + 1; };
  const line = (e) => { const l = e?.querySelector('.state-line'), s = l && read(l); return l ? [[...l.querySelector('.sq, .tess')?.classList ?? []].find((c) => c !== 'sq'), s.words, s.more, s.since].map((x) => x ?? '').join('|') : ''; };
  const turn = page.querySelector('.turn-fold:is(.live, .goes) .work-head:not([hidden])'), say = (s) => turn?.querySelector(s)?.textContent ?? '';
  const failed = page.querySelector('.failed .notice'), dock = pane.querySelector('.composer-dock');
  return { row: line(document.querySelector('.sidebar:not(.drawer) .srow.active')), head: line(pane.querySelector('.pane-head')), over: line(dock),
    turn: turn ? [say('.turn-fold-now'), say('.turn-step'), say('.turn-time')].join('|') : '', plan: turn?.closest('.turn-fold').querySelector('.plan-bar')?.getAttribute('aria-label') ?? '', line: inView(turn?.querySelector('.turn-fold-now')), card: inView(page.querySelector('.need-card .need-title')), failed: inView(failed) && failed.innerText.trim(),
    end: page.scrollHeight - page.clientHeight - page.scrollTop <= 1, bar: pane.querySelector('.agents-bar .agents-head')?.getAttribute('aria-expanded'),
    signs: pane.querySelectorAll('.pane-head :is(.sq, .tess)').length, press: dock.querySelector('.state-line')?.parentElement.tagName, tab: document.querySelector('.topbar .ws-pill.active')?.getAttribute('aria-label')?.split('. ')[1] };
})()`);
const until = async (p, expr, ms = 4000) => { await p.waitFor(expr, ms).catch(() => {}); };
/** Every paint while `go` happens and for `ms` after it: how far each of `marks` (a script that gives elements) moved up or down, and where it stood on the way. */
async function moved(p, marks, go = () => {}, ms = 1200) {
  await p.eval(`(() => { const els = ${marks}, top = (e) => Math.round(e.getBoundingClientRect().top * 2) / 2, w = window.__moved = { far: els.map(() => 0), at: els.map((e) => [top(e)]), paints: 0, gone: false }, end = performance.now() + ${ms} + 8000;
    window.__stop = 0; __paints(() => { els.forEach((e, i) => { const y = top(e); w.gone ||= !e.isConnected; if (y !== w.at[i].at(-1)) w.at[i].push(y); w.far[i] = Math.max(w.far[i], Math.abs(y - w.at[i][0])); }); w.paints++; return (window.__stop && performance.now() > window.__stop) || performance.now() > end; }); })()`);
  await go();
  await p.eval(`window.__stop = performance.now() + ${ms}`);
  await sleep(ms + 200);
  return p.eval(`window.__moved`);
}

const plan = (at, of = 7) => ({ plan: Array.from({ length: of }, (_, i) => ({ text: `Check part ${"one two three four five six seven".split(" ")[i]}`, status: i + 1 < at ? "done" : i + 1 === at ? "in_progress" : "pending" })), updated_at: Date.now() });
const READING = [{ calls: [["read", { path: "handbook/part_11/repairs.md" }]] }];

/** How often `words` can be read in the window, and every place in it that tells what its chat is doing now. (What a screen reader alone hears is no place, nor how much a turn did before it began to wait for the person.) */
const told = (p, words) => p.eval(`(() => {
  const pane = document.querySelector('.pane.focused'), page = pane.querySelector('.transcript'), t = page.getBoundingClientRect(), line = pane.querySelector('.composer-dock .state-line');
  const under = parseFloat(getComputedStyle(page).getPropertyValue('--status')) || 0, foot = t.bottom - (pane.querySelector('.jump-latest') ? 44 + under : line ? under : 0);
  const can = (r) => !!r?.height && r.top >= t.top - 1 && r.bottom <= foot + 1, see = (s) => [...page.querySelectorAll(s)].filter((e) => can(e.getClientRects()[0]));
  let text = '';
  for (const walk = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT), r = document.createRange(); walk.nextNode();) {
    const at = walk.currentNode.parentElement;
    r.selectNodeContents(walk.currentNode);
    const box = [...r.getClientRects()].find((b) => b.height);
    if (box && !at.closest('.sr-only') && (!page.contains(at) || can(box))) text += walk.currentNode.data + ' ';
  }
  const last = [...page.querySelectorAll('.item-user')].at(-1), now = (e) => !last || !!(last.compareDocumentPosition(e) & 4);
  const turn = see('.turn-fold:is(.live, .goes) .work-head:not([hidden]) .turn-fold-now');
  return { times: text.split(${q(words)}).length - 1, places: [
    ...(line ? ['line'] : []), ...turn.filter((e) => !/^(\\d+ actions?)?$/.test(e.textContent)).map(() => 'turn'), ...see('.need-card .need-title').map(() => 'card'),
    ...see('.notice-error, .notice-warning').filter(now).map(() => 'notice'), ...(turn.length ? [] : see('.work-stream, .speaker-typing').map(() => 'writes')), ...see('.item > .tool[data-status="running"]').map(() => 'step'), ...(pane.querySelector('.agents-bar') ? ['bar'] : [])] };
})()`);

/**
 * One chat in every state there is, one after the other. \`says(name, line, turn, more)\`: \`line\` is its row in the list
 * ("sign|words|what goes with them|how long", its clock as \`still\` has it), \`turn\` its turn's own line at the same moment ("words|step|clock"), and
 * \`more.at\` where a window whose header has no room for the words has them (else the turn's line, else the line over
 * the message box), \`more.terse\` what the turn's line says there. \`older\`: that many exchanges before it, to scroll in.
 */
async function everyState({ p, rpc, name, older = 0 }, says) {
  let n = 0;
  const seed = async (more = {}) => {
    const f = await wall({ phase: "seed", id: `ses_state_${++n}`, title: `${TITLE} ${n}`, notes: 0, steps: 0, history: older, elapsed: 12.4 * MIN * (2 * older + 1), ...more });
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${f.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('.pane.focused .title-text')?.textContent === ${q(`${TITLE} ${n}`)} && document.querySelector('.pane.focused .item-user')`);
    return f.id;
  };
  const tell = (id, facts) => rpc("mock_state", { session_id: id, ...facts });
  const send = async (title, text, there) => {
    const { id } = await rpc("mock_session", { title, entries: Array.from({ length: older }, (_, i) => [{ kind: "user", text: `And in week ${i + 1}?` }, { kind: "assistant", text: "The leaves tell when it is too much. ".repeat(9) }]).flat() });
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await sleep(300);
    await rpc("send", { session_id: id, content: [{ type: "text", text }] });
    await p.waitFor(`document.querySelector('.pane.focused ${there}')`, 15000);
    return id;
  };
  const later = Date.now() + 5 * HOUR;
  const time = await p.eval(`new Date(${later}).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })`);

  let id = await seed();
  // (From its first second on with a clock.)
  await says("before its first word", /^tess\|Working\|\|~?$/, /^Working\|\|(\ds)?$/, { words: "Working" });
  id = await seed({ turn: READING });
  // The step's own name and its own time, not the turn's.
  await says("at a step", "tess|Reading repairs.md||~", /^Reading repairs\.md\|\|\d+s$/);
  id = await seed({ turn: READING, task: plan(4) });
  // How far its plan is, the bar right above the turn's line shows: the line doesn't say it once more.
  const bar = (a) => !a.turn || a.plan === "step 4 of 7";
  await says("at a step of its plan", "tess|Reading repairs.md|4 of 7|~", /^Reading repairs\.md\|\|\d+s$/, { also: bar });
  await wall({ phase: "answer", text: "So far", thinking: "The list covers eleven parts." });
  await says("writing", "tess|Writing a reply|4 of 7|", /^(Writing a reply\|\|)?$/, { words: "So far", at: ["turn", "writes"], also: bar });
  // Longer than a note between two steps, it is the answer: what the agent said before is over.
  await wall({ phase: "answer", text: `, every part has its numbers. ${"The blueprints for part nine are complete. ".repeat(12)}` });
  await says("writing its answer", "tess|Writing a reply|4 of 7|", /^(Writing a reply\|\|)?$/, { words: "", at: ["turn", "writes"], also: bar });

  await wall({ phase: "finish" });
  // (The answers before it have a foot as well: its own line tells that it is over.)
  await until(p, `document.querySelector('.pane.focused .turn-fold:not(.live) .turn-fold-sum')`);
  const sum = await p.eval(`document.querySelector('.pane.focused .turn-fold:not(.live) .turn-fold-sum')?.textContent`);
  check(/^Worked for 12m.* · 3 of 7 done$/.test(sum), `${name}: ended before its plan was: how many are done, and that they are`, sum);

  id = await seed({ turn: READING });
  await wall({ phase: "busy", wait: 40_000, tried: 3 });
  await says("its model is busy", `sq-pending|${BUSY}, trying again||`, /^Claude Sonnet 5\.5 is busy, trying again in (40|3\d)s\|\|$/);
  await wall({ phase: "busy" });
  await tell(id, { waiting: "Usage limit reached", limitUntil: later });
  await says("a limit that ends at a time", `sq-pending|Usage limit reached|until ${time}|`, `Usage limit reached until ${time}||`);
  await tell(id, { waiting: null, limitUntil: null });
  await wall({ phase: "local_wait", waiting: true });
  await says("the local model is in use", "sq-pending|Waiting for the local model|another chat is using it|", "Waiting for the local model||", { row: "sq-pending|Waiting for the local model||" });
  await wall({ phase: "local_wait", waiting: false });
  await tell(id, { waiting: "Waiting for a free processor" });
  await says("no free processor", "sq-pending|Waiting for a free processor||", "Waiting for a free processor||");
  await tell(id, { waiting: null, helper_queued: true });
  await says("its turn has not come", "sq-pending|Waiting for its turn||", "Waiting for its turn||");
  await tell(id, { helper_queued: null, status: "compacting" });
  await says("shortening its history late in a turn", "tess|Shortening the chat history||~", /^Shortening the chat history\|\|\ds$/);
  await tell(id, { status: "running" });
  await wall({ phase: "approve" });
  // For what stands on its card, and in the header where that has room for it. The turn's line keeps to what was done before,
  // and the tab of this mosaic doesn't call the person to where they are.
  const quiet = /^(?!Needs you)/;
  await says("an approval", "sq-approval|Change files?||", "1 action||", { tab: quiet, at: "card", terse: "1 action||", words: "Changes files" });
  await wall({ phase: "approve" });
  await says("two at once", "sq-approval|Change files?|and 1 more|", "1 action||", { tab: quiet, at: "card", terse: "1 action||", words: "Changes files" });
  await send("Paint for the hall", "ask me a question", ".need-card");
  await says("a question", "sq-approval|Where should the tomatoes go next year?||", "||", { at: "card" });
  await send("Garden sensors", "ask me for a login", ".need-card");
  await says("a login", (a) => a.startsWith("sq-approval|"), "", { at: "card" });

  // ── helpers: while the turn waits for them, and after it ──
  const parent = await seed({ turn: [{ calls: [["agent", { tasks: [{ name: "sources" }, { name: "dates" }] }]] }] });
  for (const title of ["sources", "dates"]) await wall({ phase: "seed", id: `ses_state_${title}`, title, helper: true, parent, linked: true, steps: 3 });
  await says("helpers in its turn", "tess|2 helpers working||~", /^2 helpers working\|\|\d+s$/, { at: "turn,bar", also: (a) => a.bar === "false" });
  await says.helpers?.();
  // Its answer is there, and it isn't over: its line goes on for them.
  id = await seed({ turn: [{ calls: [["agent", { tasks: [{ name: "pictures" }, { name: "tables" }] }]] }] });
  await wall({ phase: "finish" });
  for (const title of ["pictures", "tables"]) await wall({ phase: "seed", id: `ses_state_${title}`, title, helper: true, parent: id, linked: true, steps: 3 });
  await says("helpers after its answer", "tess|2 helpers working||~", /^2 helpers working\|\|\d+s$/, { at: "turn,bar" });
  // By which of its turns they were started an older server doesn't say: the bar has them, and nothing repeats it.
  id = await seed({ turn: READING });
  await wall({ phase: "finish" });
  for (const title of ["maps", "names"]) await wall({ phase: "seed", id: `ses_state_${title}`, title, helper: true, parent: id, steps: 3 });
  await says("helpers of no known turn", "tess|2 helpers working||~", "", { at: "bar", times: 0 });

  // ── in a channel, where a turn has no line of its own: who has the word, its step, its words. It has a list of its own ──
  const list = (tab) => p.eval(`__mod('components/Sidebar.tsx').then((m) => m.showSidebarTab('${tab}'))`);
  await list("channels");
  await seed({ room: true });
  await wall({ phase: "asked" });
  await says("a bot has the word in a channel", "tess|@nova is replying||", "", { at: "writes", words: "is typing" });
  await wall({ phase: "call", call: READING[0].calls[0] });
  await says("its step in a channel", "tess|Reading repairs.md||~", "", { at: "step", words: "repairs.md" });
  await wall({ phase: "asked" });
  await says("it goes on in a channel, and nothing of that is there yet", "tess|@nova is replying||", "", { at: "line" });
  await wall({ phase: "answer", text: "So far" });
  await says("it writes in a channel", "tess|@nova is replying||", "", { at: "writes", words: "So far" });
  await list("chats");

  // ── at rest ──
  id = await seed({ turn: READING });
  await wall({ phase: "finish", error: `${BUSY}.\nHTTP 529: Overloaded` });
  await says("it failed", `sq-error|${BUSY}|Try again|just now`, "", { at: "notice", row: `sq-error|${BUSY}||just now`, also: (a) => a.failed === `${BUSY}.` });
  id = await seed({ turn: READING });
  await wall({ phase: "finish", notice: "Paused after 40 steps in one turn. Send a message to continue." });
  await says("paused by its own limit", "sq-error|Paused after 40 steps|Reply to go on|just now", "", { at: "notice", row: "sq-error|Paused after 40 steps||just now" });
  id = await seed({ turn: READING });
  await wall({ phase: "finish", notice: "Cut off by a restart. Send a message to continue." });
  await says("cut off by a restart", "sq-error|Cut off by a restart|Reply to go on|just now", "", { at: "notice", row: "sq-error|Cut off by a restart||just now" });
  id = await seed({ turn: READING });
  await rpc("abort", { session_id: id });
  await says("stopped by the person", "", "", { at: "" });
  id = await seed({ turn: READING });
  await wall({ phase: "finish" });
  await says("done, on the screen", "", "", { at: "" });
  await tell(id, { wake: { words: "Waiting", until: later } });
  await says("it goes on by itself at a time", `sq-pending|Waiting|looks again at ${time}|`, "", { words: `looks again at ${time}`, also: (a) => a.press !== "BUTTON" });
  await tell(id, { wake: null, status: "compacting" });
  await says("shortening its history after its answer", "tess|Shortening the chat history||~", /^(Shortening the chat history\|\|\ds)?$/, { at: ["turn", "line"] });
  await tell(id, { status: "idle" });

  // ── what the list says and nothing on the page does: its words are said all the same ──
  const only = async (title, facts, line, more = {}) => {
    const talk = await rpc("mock_session", { title, entries: Array.from({ length: older + 1 }, (_, i) => [{ kind: "user", text: `And in week ${i + 1}?` }, { kind: "assistant", text: "Keep them at 20 degrees and turn them once a day. ".repeat(older ? 9 : 1) }]).flat() });
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${talk.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('.pane.focused .title-text')?.textContent === ${q(title)} && document.querySelector('.pane.focused .item-user')`);
    await tell(talk.id, facts);
    await says(title, line, "", { at: "line", ...more });
  };
  await only("helpers this device knows nothing of", { status: "running", says: { waits: "Waiting for 3 helpers", doing: "Starting a helper", since: Date.now() - 8.5 * MIN } }, "sq-pending|Waiting for 3 helpers||8m");
  await only("a failure without its notice", { status: "error", says: { stopped: "Gemma 4 can't be reached", helps: "Try again" } }, "sq-error|Gemma 4 can't be reached|Try again|just now", { row: "sq-error|Gemma 4 can't be reached||just now" });
}

/** On a computer the list, the tab, the header and the turn's own line say the same, and the header is the one place for it. */
async function onComputer() {
  console.log("— every state: 1440 x 900");
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const ws = await wsClient("Every state");
  const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  const p = await device();
  await p.viewport(1440, 900, false, 1);
  await p.send("Emulation.setTimezoneOverride", { timezoneId: zoneAt(20) });
  await signIn(p, "Every state");
  await p.theme("dark");
  const says = async (name, line, turn, more = {}) => {
    const right = (a) => is(more.row ?? line, still(a.row)) && is(line, still(a.head)) && new Set([a.row, a.head, a.turn].map(clockOf).filter(Boolean)).size <= 1 && (typeof line !== "function" || a.row === a.head) && !a.over && is(turn, a.turn) && (!more.tab || is(more.tab, a.tab ?? "")) && (!more.also || more.also(a)) && (more.at !== "card" || a.card);
    let a;
    for (const end = Date.now() + 5000; !right((a = await here(p))) && Date.now() < end;) await sleep(100);
    check(right(a), `${name}: list, header and turn say the same, the header once`, { want: [String(line), String(turn)], ...a });
    await p.shot(`${SHOTS}/chat-state-${name.replace(/\W+/g, "-")}.png`);
  };
  says.helpers = async () => {
    await p.click(".pane.focused .head-state");
    await sleep(200);
    check((await here(p)).bar === "true" && await p.eval(`document.querySelectorAll('.pane.focused .helper-row').length`) === 2, "…and pressed, the words show who they are", await here(p));
    await p.click(".pane.focused .head-state");
  };
  await everyState({ p, rpc, name: "1440 x 900" }, says);
  // ── deleted while it works, on another device: its words go with it ──
  const { id } = await wall({ phase: "seed", id: "ses_state_gone", title: "Soon gone", turn: READING });
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  await until(p, `document.querySelector('.pane.focused .head-state')?.textContent.includes('Reading')`);
  const words = await p.eval(`document.querySelector('.pane.focused .head-state')?.textContent`);
  await rpc("delete_session", { session_id: id });
  await until(p, `!document.querySelector('.pane.focused .head-state')`);
  await sleep(400);
  check(/Reading/.test(words) && !p.errors.length && await p.eval(`!document.querySelector('.pane.focused .head-state')`), "a chat that is deleted while it works takes its words along", { words, errors: p.errors });
  check(!p.errors.length, "every state: no errors", p.errors);
  ws.close();
  await p.close();
}

/** A window whose header has no room for the words: at rest, with the end in view, they can be read in it in every state, in one place, and once. Further up as well. */
async function inWindow(shape, w, h) {
  console.log(`— every state: ${shape}`);
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const ws = await wsClient(`States ${shape}`);
  const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  const p = await device();
  await p.viewport(w, h, true, 2);
  await p.send("Emulation.setTimezoneOverride", { timezoneId: zoneAt(shape === "cover" ? 20 : 8) });
  await signIn(p, `States ${shape}`);
  await p.theme("dark");
  if (shape === "shared Fold") {
    const [one, two] = [await rpc("mock_session", { title: "Beside it", entries: [{ kind: "user", text: "Another chat" }] }), await rpc("mock_session", { title: "This one", entries: [{ kind: "user", text: "One more" }] })];
    await p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession('${one.id}', { pane: m.workspace.focused() }); m.openSession('${two.id}', { beside: true }); })`);
    await until(p, `document.querySelectorAll('.pane').length === 2`);
  }
  const says = async (name, line, turn, more = {}) => {
    const words = more.words ?? (typeof line === "string" ? line.split("|")[1] : ""), times = more.times ?? (words ? 1 : 0);
    const places = (Array.isArray(more.at) ? more.at : [more.at ?? (turn ? "turn" : "line")]);
    let a;
    const look = async () => { a = { ...(await here(p)), ...(await told(p, words)) }; return places.includes(a.places.join()) && (!words || a.times === times) && !a.signs && !a.head && (a.places.join() !== "line" || is(line, still(a.over))) && (!more.terse || a.turn === more.terse) && (!more.also || more.also(a)); };
    for (const end = Date.now() + 5000; !(await look()) && Date.now() < end;) await sleep(100);
    // What comes a moment later would be the second one.
    await sleep(700);
    check(await look(), `${shape}, ${name}: it can be read in the window, in one place and once`, { want: [places, words, times], ...a });
    await p.shot(`${SHOTS}/chat-window-${w}-state-${name.replace(/\W+/g, "-")}.png`);
    // Further up the line says it, unless what does is always in view.
    if (!line || /bar/.test(places)) return;
    await readEarlier(p);
    const up = async () => { a = { ...(await here(p)), ...(await told(p, words)) }; return !a.end && a.places.join() === "line" && (typeof line === "function" ? line(a.over) : is(line, still(a.over)) || still(a.over) === more.row) && !a.signs; };
    for (const end = Date.now() + 3000; !(await up()) && Date.now() < end;) await sleep(100);
    check(await up(), `${shape}, ${name}: …and further up over the message box`, { want: String(line), ...a });
    await p.eval(`document.querySelector('.pane.focused .jump-latest')?.click()`);
    await until(p, `!document.querySelector('.pane.focused .jump-latest')`);
  };
  await everyState({ p, rpc, name: shape, older: 3 }, says);
  check(!p.errors.length, `${shape}, every state: no errors`, p.errors);
  ws.close();
  await p.close();
}

/** A window whose header has no room for the words: once, in one line over the message box, or where the chat says it itself. */
async function narrowWindow(shape, w, h) {
  console.log(`— the window: ${shape}`);
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const ws = await wsClient(`Window ${shape}`), shared = shape === "shared Fold";
  const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  const p = await device();
  await p.viewport(w, h, true, 2);
  await signIn(p, `Window ${shape}`);
  await p.theme("dark");
  const open = (id, more = "{ pane: m.workspace.focused() }") => p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', ${more}))`);
  const shot = (name) => p.shot(`${SHOTS}/chat-window-${w}-${name}.png`);
  if (shared) await open((await rpc("mock_session", { title: "Beside it", entries: [{ kind: "user", text: "Another chat" }] })).id);
  const f = await wall({ phase: "seed", id: `ses_window_${w}`, title: TITLE, notes: 0, turn: READING, history: 8, elapsed: 12.4 * MIN * 17, task: plan(4) });
  await open(f.id, shared ? "{ beside: true }" : undefined);
  await p.waitFor(`document.querySelector('.pane.focused .turn-fold.live .work-head')`);
  if (shared) check(await p.eval(`document.querySelectorAll('.pane').length === 2 && document.querySelector('.pane.focused').clientWidth < 400`), `${shape}: two chats side by side`);
  await sleep(900);
  const text = `[document.querySelector('.pane.focused .transcript'), document.querySelector('.pane.focused .composer textarea')].map((e, i) => i ? e : [...e.querySelectorAll('.transcript-inner > .item')].find((r) => r.getBoundingClientRect().top > e.getBoundingClientRect().top + 40))`;
  const END = `[[...document.querySelectorAll('.pane.focused .transcript-inner > .item:not([hidden]) p')].at(-1), document.querySelector('.pane.focused .composer textarea')]`;
  const settled = async (want, ms = 3000) => { let a; for (const end = Date.now() + ms; still((a = await here(p)).over) !== want && Date.now() < end;) await sleep(80); await sleep(500); return here(p); };
  const back = async () => { await p.eval(`__mod('lib/bus.ts').then(() => document.querySelector('.pane.focused .jump-latest')?.click())`); await until(p, `!document.querySelector('.pane.focused .jump-latest')`); await sleep(600); };

  // ── at its end its own line says it. Out of view, one line over the message box does ──
  let a = await here(p);
  check(a.line && !a.over && !a.signs && !a.head, `${shape}: at the end its turn's line says it, and nothing repeats it`, a);
  await shot("end");
  await readEarlier(p);
  const WORKS = "tess|Reading repairs.md|4 of 7|~";
  a = await settled(WORKS);
  check(!a.line && still(a.over) === WORKS && a.press === "BUTTON" && !a.signs, `${shape}: scrolled up, the line over the message box says it, as the list does`, a);
  await shot("away");
  const tall = await p.eval(`(() => {
    const pane = document.querySelector('.pane.focused'), line = pane.querySelector('.activity'), r = line.getBoundingClientRect(), hit = getComputedStyle(line, '::after'), words = line.firstElementChild.getBoundingClientRect(), box = pane.querySelector('.composer').getBoundingClientRect();
    const way = pane.querySelector('.jump-latest').getBoundingClientRect(), on = (y) => !!document.elementFromPoint(way.left + way.width / 2, y)?.closest('.jump-latest');
    return { one: r.height, reach: r.height - parseFloat(hit.top) - parseFloat(hit.bottom), sides: [words.left - box.left, words.right - box.right], under: r.bottom - box.top, way: way.bottom - r.top, tall: way.height, on: on(way.top - 5) && on(way.top + 2) && on(way.bottom - 2) && on(way.bottom + 5) };
  })()`);
  check(tall.one <= 28 && tall.reach >= 44 && tall.sides.every((d) => Math.abs(d) < 1) && tall.under <= 0 && tall.under > -6, `${shape}: …one line on the message box's edges, and a finger's target`, tall);
  check(Math.abs(tall.way + 6) < 1 && tall.tall >= 32 && tall.on, `${shape}: …the way back stands over it, with a finger's room around it`, tall);
  await p.click(".pane.focused .activity");
  await until(p, `document.querySelector('.pane.focused .work-step')`);
  a = await settled("");
  check(a.end && a.line && !a.over && await p.eval(`!!document.querySelector('.pane.focused .work-step')`), `${shape}: pressed, it shows the work at its end, where the turn's line says it again`, a);

  // ── a long report under it pushes its line out of view: the other one comes, and the end stays where it is ──
  await p.click(".pane.focused .work-head");
  await wall({ phase: "say", text: Array.from({ length: 14 }, (_, i) => `Part ${i + 1} of the list agrees with the chapter, and the sizes in it are the ones the rules give for that part of the book.`).join("\n\n") });
  await until(p, `document.querySelector('.pane.focused .transcript').innerText.includes('Part 14 of the list')`);
  a = await here(p);
  let m = await moved(p, END);
  const b = await here(p);
  check(!b.line && b.over.startsWith("tess|") && !a.over && m.far.every((d) => d < 0.5) && m.paints > 20, `${shape}: when a long report pushes the turn's line out of view the other one comes, and no word moves for it`, { before: a.over, ...b, ...m });
  await shot("report");

  // ── a card comes while the reader is up in older text ──
  await readEarlier(p);
  await settled(still(b.over));
  m = await moved(p, text, () => wall({ phase: "approve" }));
  a = await settled("sq-approval|Change files?||");
  check(a.over === "sq-approval|Change files?||" && !a.card && !a.signs, `${shape}: a question that comes out of view stands in the same line`, a);
  check(m.paints > 20 && !m.gone && m.far.every((d) => d < 0.5), `${shape}: …and neither what is read nor the message box moves in any frame`, m);
  await shot("needs");
  await p.click(".pane.focused .activity");
  await until(p, `document.activeElement?.matches('.need-card')`);
  a = await settled("");
  check(a.card && !a.over && await p.eval(`!!document.activeElement?.matches('.need-card')`), `${shape}: pressed, it leads to the card, and the card says it alone`, a);
  await shot("card");

  // ── it stopped ──
  await wall({ phase: "finish", error: `${BUSY}.\nHTTP 529: Overloaded` });
  await until(p, `document.querySelector('.pane.focused .failed .notice')`);
  await back();
  a = await here(p);
  check(a.failed && !a.over && !a.signs, `${shape}: why it stopped, with what helps, is in view: nothing repeats it`, a);
  await readEarlier(p);
  a = await settled(`sq-error|${BUSY}|Try again|just now`);
  check(a.over === `sq-error|${BUSY}|Try again|just now` && a.press === "BUTTON", `${shape}: out of view, the line says the same`, a);
  await shot("stopped");
  await p.click(".pane.focused .activity");
  a = await settled("");
  check(a.failed && !a.over, `${shape}: pressed, it leads to why`, a);

  // ── a state comes and goes in a chat at rest: a reader up in the text and one at the end ──
  const calm = (await rpc("mock_session", { title: "Tomato seedlings", entries: Array.from({ length: 8 }, (_, i) => [{ kind: "user", text: `And in week ${i + 1}?` }, { kind: "assistant", text: `Keep them at ${20 - i} degrees, turn them once a day and water them from below. ${"The leaves tell when it is too much. ".repeat(4)}` }]).flat() })).id;
  await open(calm);
  await p.waitFor(`document.querySelectorAll('.pane.focused .item-user').length > 2`);
  await sleep(900);
  a = await here(p);
  check(!a.over && !a.head && !a.signs, `${shape}: at rest nothing says anything`, a);
  const later = Date.now() + 5 * HOUR, WAITS = /^sq-pending\|Waiting\|looks again .*\d.*\|$/;
  const tell = (facts) => rpc("mock_state", { session_id: calm, ...facts });
  m = await moved(p, END, () => tell({ wake: { words: "Waiting", until: later } }));
  a = await here(p);
  check(WAITS.test(a.over) && a.press === "SPAN", `${shape}: a chat that goes on by itself says when, over the message box`, a);
  check(m.paints > 20 && m.far.every((d) => d < 0.5), `${shape}: …for which neither the last answer nor the message box moves`, m);
  await shot("waits");
  await readEarlier(p);
  await sleep(300);
  const over = await p.eval(`document.querySelector('.pane.focused .activity').getBoundingClientRect().top - document.querySelector('.pane.focused .jump-latest').getBoundingClientRect().bottom`);
  check(Math.abs(over - 6) < 1, `${shape}: the way back stands over that line too, not on it`, over);
  for (const [what, facts, over] of [["goes", { wake: null }, ""], ["comes", { status: "running" }, "tess|Working||"], ["goes again", { status: "idle" }, ""]]) {
    m = await moved(p, `[...${text}, document.querySelector('.pane.focused .jump-latest')]`, () => tell(facts));
    a = await here(p);
    check(!m.gone && m.paints > 20 && m.far.every((d) => d < 0.5) && still(a.over).replace("~", "") === over, `${shape}: while the line ${what}, nothing moves for a reader up in the text, nor does the way back`, { ...m, over: a.over });
    if (!over) await shot(`way-back-${what.replace(/ /g, "-")}`);
  }
  check(!p.errors.length, `${shape}: no errors`, p.errors);
  ws.close();
  await p.close();
}

/** Two chats side by side on a computer, 580 px each: the words first, then the name, and the model's name gives way to them. */
async function narrowHeader() {
  console.log("— a header of 580 px");
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const ws = await wsClient("Narrow header");
  const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  const p = await device();
  await p.viewport(1440, 900, false, 1);
  await signIn(p, "Narrow header");
  await p.theme("dark");
  const open = (id, more = "{ pane: m.workspace.focused() }") => p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', ${more}))`);
  await open((await rpc("mock_session", { title: "Beside it", entries: [{ kind: "user", text: "Another chat" }] })).id);
  const f = await wall({ phase: "seed", id: "ses_narrow", title: `${TITLE} and the rules of the manual`, steps: 2, history: 3, elapsed: 12.4 * MIN });
  await wall({ phase: "finish" });
  await open(f.id, "{ beside: true }");
  await p.waitFor(`document.querySelector('.pane.focused .item-user')`);
  await sleep(700);
  const LOOK = `(() => {
    const h = document.querySelector('.pane.focused .pane-head'), words = h.querySelector('.state-words'), chip = h.querySelector('.model-chip');
    const box = (s) => { const r = h.querySelector(s)?.getBoundingClientRect(); return r?.width ? [r.left, r.right].map((n) => Math.round(n * 2) / 2) : null; };
    const name = h.querySelector('.title-text');
    return { width: h.clientWidth, stack: box('.title-stack'), whole: name.scrollWidth <= name.clientWidth, needs: name.scrollWidth, name: box('.title-text'), words: box('.head-state'), chip: box('.model-chip'), model: box('.model-chip-name'), level: box('.model-chip-think'), says: words?.textContent, cut: !!words && words.scrollWidth > words.clientWidth, tip: chip.dataset.tip, label: chip.getAttribute('aria-label') };
  })()`;
  const look = () => p.eval(LOOK);
  const rest = await look();
  check(rest.width > 540 && rest.width < 620 && !rest.words && rest.model, "at rest the header has the name and the model", rest);
  await p.shot(`${SHOTS}/chat-header-rest.png`);
  // The model and how hard it thinks, the same at every width, in words one knows.
  for (const [provider, model, thinking, level] of [["anthropic", "claude-sonnet-5-5", "medium", "Medium"], ["local", "qwen3-32b", "auto", "Extra high"], ["openrouter", "deepseek/deepseek-v3.2", "auto", undefined]]) {
    await rpc("update_session", { session_id: f.id, model: { provider, model }, thinking });
    await sleep(300);
    const shows = await p.eval(`(async () => {
      const pane = document.querySelector('.pane.focused'), was = pane.style.width, out = [];
      for (const w of [286, 420, 490, 566, 640, 642, 900]) {
        pane.style.width = w + 'px';
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const seen = (s) => { const e = [...pane.querySelectorAll('.pane-head ' + s)].find((e) => e.offsetWidth), r = e?.getBoundingClientRect(), h = pane.querySelector('.pane-head').getBoundingClientRect(); return e && r.left >= h.left && r.right <= h.right ? e.textContent : undefined; };
        out.push([w, seen(':is(.model-chip-name, .model-sub > span:first-child)'), seen(':is(.model-chip-think, .model-sub-think)')]);
      }
      pane.style.width = was;
      return out;
    })()`);
    check(shows.every((x) => x[1] === shows[0][1] && x[1] && x[2] === shows[0][2]) && (shows[0][2] ?? undefined) === level, `${model}: ${level ?? "no level"} at every width`, shows);
  }
  await rpc("update_session", { session_id: f.id, model: { provider: "anthropic", model: "claude-sonnet-5-5" }, thinking: "medium" });
  await sleep(300);
  const still = await look();
  // The next turn begins, and says what it does.
  await rpc("mock_state", { session_id: f.id, status: "running" });
  const seen = [];
  for (const words of ["Reading the rules", "Comparing both copies of the parts list", "Counting"]) {
    await wall({ phase: "say", text: `${words}.` });
    await until(p, `document.querySelector('.pane.focused .head-state .state-words')?.textContent === ${q(words)}`);
    await sleep(150);
    seen.push(await look());
    await p.shot(`${SHOTS}/chat-header-${seen.length}.png`);
  }
  check(seen.length === 3 && seen.every((a) => a.words && (!a.cut || a.words[1] - a.words[0] >= 195) && a.name && a.name[1] <= a.words[0]), "at work its words stand beside the name, in full or with some 200 px", seen);
  check(seen.every((a) => !a.chip && !a.model && !a.level) && rest.chip && rest.model, "…and the model gives way to them with its arrow, as it stood there at rest (the menu has it then)", seen.map((a) => [a.chip, a.model, a.level, a.tip, a.label]));
  check(new Set(seen.map((a) => q([a.name, a.words?.[0], a.chip]))).size === 1, "from one step to the next nothing in the header moves", seen);
  check(seen.every((a) => !a.whole && a.stack[1] - a.words[0] >= 195), "…a long name leaves them that much", seen.map((a) => [a.name, a.words, a.stack]));
  // One turn often follows the other: what the header says does not go for that moment, nor does the model's name come.
  await p.eval(`(() => { const w = window.__gap = { paints: 0, without: 0, places: [] }, end = performance.now() + 1500; __paints(() => { const a = ${LOOK}; w.paints++; w.without += !a.words; const at = JSON.stringify([a.name, a.words?.[0], a.chip]); if (w.places.at(-1) !== at) w.places.push(at); return performance.now() > end; }); })()`);
  await rpc("mock_state", { session_id: f.id, status: "idle" });
  await sleep(150);
  await rpc("mock_state", { session_id: f.id, status: "running" });
  await sleep(1600);
  const gap = await p.eval(`window.__gap`);
  check(gap.paints > 30 && !gap.without && gap.places.length === 1, "between two turns nothing in it comes and goes", gap);
  // A name of the usual length is whole, and the words begin right after it, whatever they are.
  await rpc("update_session", { session_id: f.id, title: "Fix flaky websocket reconnect test" });
  await until(p, `document.querySelector('.pane.focused .title-text')?.textContent.startsWith('Fix flaky')`);
  await sleep(300);
  const usual = await look();
  check(usual.whole && usual.words[0] - usual.name[1] < 30 && !usual.cut, "a name of the usual length is whole, and the words begin right after it", usual);
  await p.shot(`${SHOTS}/chat-header-usual.png`);
  await rpc("update_session", { session_id: f.id, title: `${TITLE} and the rules of the manual` });
  await sleep(300);
  const [x, y] = await p.eval(`(() => { const r = document.querySelector('.pane.focused .head-state .state-words').getBoundingClientRect(); return [r.left + 10, r.top + r.height / 2]; })()`);
  for (const clickCount of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
  await until(p, `__mod('lib/workspace.ts').then((m) => !!m.workspace.maximized())`, 2000);
  check(await p.eval(`__mod('lib/workspace.ts').then((m) => !!m.workspace.maximized())`), "a double click on the words makes the tile large, as anywhere in its header");
  await rpc("mock_state", { session_id: f.id, status: "idle" });
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.toggleMaximize())`);
  await sleep(900);
  check(q(await look()) === q(still), "at rest again it is as it was", await look());
  check(!p.errors.length, "header: no errors", p.errors);
  ws.close();
  await p.close();
}

const SHAPES = [["desktop", 1440, 900, "dark"], ["compact", 1316, 822, "light"], ["cover", 344, 882, "light"], ["open", 693, 769, "dark"], ["phone", 412, 915, "dark"]];

run(async () => {
  for (const [shape, w, h, theme] of SHAPES) {
    console.log(`— ${shape} (${theme})`);
    const phone = !["desktop", "compact"].includes(shape), compact = shape === "compact";
    const side = phone ? ".drawer-layer.open .sidebar" : ".sidebar:not(.drawer)";
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const ws = await wsClient(`Now ${shape}`);
    const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
    for (const s of await rpc("list_sessions", { archived: false })) if (s.kind === "chat") await rpc("update_session", { session_id: s.id, archived: true, pinned: false });
    const ids = {}, titles = chatsAt(0).map(([title]) => title);
    for (const title of titles) { ids[title] = (await rpc("create_session", { title })).id; await rpc("update_session", { session_id: ids[title], title }); }
    const p = await device();
    await p.viewport(w, h, phone, phone ? 2 : 1);
    await signIn(p, `Now ${shape}`);
    await p.theme(theme);
    if (compact) await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('density', 'compact'))`);
    const drawer = async () => { if (phone) { await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(true))`); await p.waitFor(`document.querySelector('${side} .srow')`); await sleep(350); } };
    const shot = (name) => p.shot(`${SHOTS}/chat-now-${shape}-${theme}-${name}.png`);
    /** The server's word on some chats, as `session_updated` brings it. Their order stays: nobody wrote. */
    const T = Date.now(), CHATS = chatsAt(T);
    const say = (list) => p.eval(`__mod('lib/store.ts').then((m) => { for (const [id, of, at] of ${q(list.map(([id, of]) => [id, of, T - 3.5 * MIN - Object.values(ids).indexOf(id)]))}) m.upsertSession({ ...m.state.sessions[id].info, preview: 'Here is what I found.', updated_at: at, status: 'idle', now: undefined, ...of }); })`);
    const rows = () => p.eval(`[...document.querySelectorAll('${side} .srow')].map((r) => {
      const box = (e) => { if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom }; };
      const at = box(r), line = r.querySelector('.state-line'), name = r.querySelector('.srow-title'), words = line?.querySelector('.state-words');
      const mid = (e) => { const b = box(e); return b && Math.round((b.y + b.h / 2 - at.y) * 10) / 10; };
      return { name: name.textContent, y: at.y, h: at.h, left: box(name).x - at.x, lineLeft: line ? box(line).x - at.x : null, nameAt: mid(name), lineAt: line ? mid(line) : null, bold: Number(getComputedStyle(name).fontWeight) >= 600,
        signs: [...r.querySelectorAll('.sq, .tess')].map((e) => [...e.classList].find((c) => c !== 'sq')), ...(${READ})(line),
        colour: words && getComputedStyle(words).color, quiet: getComputedStyle(r.querySelector('.state-since') ?? r).color,
        over: line ? Math.max(...[...line.children].map((c) => c.getBoundingClientRect().right)) > line.getBoundingClientRect().right + 0.5 : false,
        label: r.querySelector('.srow-main').getAttribute('aria-label'), tip: r.querySelector('.srow-main').title };
    })`);
    const quiet = CHATS.map(([title]) => [ids[title], {}]), busy = CHATS.map(([title, of]) => [ids[title], of]);
    await say(quiet);
    await drawer();
    await sleep(300);
    const before = await rows();
    check(before.map((r) => r.name).join() === titles.join() && new Set(before.map((r) => r.left)).size === 1, `${shape}: twelve names in their order, all starting on one edge`, before.map((r) => [r.name, r.left]));
    check(before.every((r) => r.lineAt === null && !r.signs.length && !r.bold && Math.abs(r.nameAt - r.h / 2) <= 1), `${shape}: chats at rest are a name in the middle of its row, nothing else`, before.filter((r) => r.lineAt !== null || r.signs.length || Math.abs(r.nameAt - r.h / 2) > 1));
    await shot("rest");

    // ── nothing but the names moves when the lines come ──
    for (const [title, , , unseen] of CHATS) if (unseen) await rpc("mock_inbox", { add: { title, body: "Done.", kind: "finished", source: "chat", session_id: ids[title] } });
    await sleep(300);
    const watch = p.eval(`new Promise((done) => { const seen = new Set(), t0 = performance.now(); (function frame() {
      seen.add([...document.querySelectorAll('${side} .srow')].map((r) => { const b = r.getBoundingClientRect(); return b.y + '/' + b.height; }).join());
      performance.now() - t0 < 700 ? requestAnimationFrame(frame) : done(seen.size); })(); })`);
    await say(busy);
    check(await watch <= 2, `${shape}: seven of them get a line and one goes to the top, in one step: no row is seen on its way or growing`);
    const now = await rows(), waits = "Clean up the backup disk";
    check(now.map((r) => r.name).join() === [waits, ...titles.filter((t) => t !== waits)].join() && now.every((r, i) => r.h === before[i].h), `${shape}: …the one that waits for the person stands first, the others keep their order and their height`, now.map((r) => [r.name, r.y, r.h]));
    check(await p.eval(`document.querySelector('${side} .sb-scroll').innerText.trim().startsWith('Needs you')`), `${shape}: …under a heading of its own`);
    await shot("busy");

    // ── what they say ──
    const wrong = CHATS.flatMap(([title, , line, unseen]) => {
      const r = now.find((r) => r.name === title), [sign, words, more, since] = line ?? [];
      const is = (want, got) => want instanceof RegExp ? want.test(got) : got === want;
      const same = !line ? r.lineAt === null && !r.signs.length : r.signs.join() === (sign ?? "") && (compact ? r.words === undefined && r.more === undefined : is(words, r.words) && is(more, r.more)) && is(since, r.since);
      return same && r.bold === (!!unseen && sign === "sq-new") ? [] : [r];
    });
    check(!wrong.length, `${shape}: each says one thing with at most one sign, the ones at rest nothing${compact ? "; compact shows the sign and the time" : ""}`, wrong);
    const lines = now.filter((r) => r.lineAt !== null);
    check(new Set(lines.map((r) => r.lineAt)).size === 1 && new Set(lines.map((r) => r.nameAt)).size === 1 && !lines.some((r) => r.over) && (compact || lines.every((r) => r.lineLeft === r.left)), `${shape}: every line and every name over one stands at the same height and on the same edge, and nothing runs out of its row`, lines.map((r) => [r.name, r.nameAt, r.lineAt, r.left, r.lineLeft, r.over]));
    if (!compact) {
      check(lines.every(whole) && !lines.some((l) => l.cut && l.kind === "needs"), `${shape}: no words are cut for what goes with them`, lines.filter((l) => l.cut));
      const colours = new Map(lines.map((r) => [r.name, r.colour]));
      check([...colours].filter(([, c]) => c !== colours.get("Quarterly report")).map(([n]) => n).join() === "Clean up the backup disk,Garage door sensor", `${shape}: the words of the one that waits for the person and of the one that failed are the only ones with a colour`, [...colours]);
    }
    const asks = now.find((r) => r.name === "Clean up the backup disk");
    check(asks.label === "Clean up the backup disk, Needs you: Delete 2 folders? and 1 more, 4m" && /Needs you: Delete 2 folders\? and 1 more/.test(asks.tip), `${shape}: a screen reader hears it, and the tooltip has it in full`, asks);

    // ── in a list too long to see at once, its tab leads to the one that waits ──
    await p.viewport(w, 360, phone, phone ? 2 : 1);
    await sleep(200);
    const list = `document.querySelector('${side} .sb-scroll')`;
    await p.eval(`${list}.scrollTop = 1e6`);
    await sleep(200);
    const inView = () => p.eval(`(() => { const s = ${list}.getBoundingClientRect(), r = [...document.querySelectorAll('${side} .srow')].find((r) => r.querySelector('.srow-title').textContent === 'Clean up the backup disk')?.getBoundingClientRect(); return !!r && r.top >= s.top && r.bottom <= s.bottom; })()`);
    const away = !(await inView());
    await p.click(`${side} .sb-tab[id$="-chats"]`);
    await sleep(600);
    check(away && await inView(), `${shape}: Chats, pressed again, goes to the one that waits for the person`, { away });
    await p.viewport(w, h, phone, phone ? 2 : 1);
    await sleep(200);

    // ── the mosaic tabs and the phone's cards say the same ──
    const words = (id) => now.find((r) => ids[r.name] === id);
    await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(false))`);
    const open = (list, mosaic) => p.eval(`__mod('lib/workspace.ts').then(async (m) => { m.switchWorkspace(${mosaic}); for (const id of ${q(list)}) m.openSession(id, { beside: true }); })`);
    const team = ["Clean up the backup disk", "Tomato seedlings", "Refactor the session store", "Reading list"].map((t) => ids[t]);
    await open(team, 1);
    await sleep(500);
    if (!phone) {
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.switchWorkspace(0))`);
      await sleep(400);
      const tab = () => p.eval(`(() => { const t = document.querySelector('.topbar .ws-pill[data-ws="1"]'); return { label: t.getAttribute('aria-label'), tip: t.dataset.tip, weight: Number(getComputedStyle(t.querySelector('.ws-num')).fontWeight), signs: [...t.querySelectorAll('.sq, .tess')].map((e) => [...e.classList].find((c) => c !== 'sq')).join(), map: !!t.querySelector('.ws-map'), wide: t.offsetWidth, line: getComputedStyle(t, '::after').content + getComputedStyle(t).boxShadow }; })()`);
      const calm = await tab();
      await say(busy);
      await sleep(400);
      let t = await tab();
      check(t.signs === "sq-approval" && !t.map && t.label.endsWith("Needs you: Delete 2 folders? and 1 more") && t.tip.endsWith("\nNeeds you: Delete 2 folders? and 1 more"), `${shape}: the tab of another mosaic says that one of its chats needs the person, and for what: one sign, where its map was`, t);
      check(t.wide === calm.wide && t.line === calm.line, `${shape}: …nothing else about the tab changes, not its width either`, { t, calm });
      await shot("tabs");
      /** Its turn ended, as the server tells it: in the chat's own line, and with an entry in the bell. */
      const ended = async (title) => {
        await rpc("mock_inbox", { add: { title, body: "Done.", kind: "finished", source: "chat", session_id: ids[title] } });
        await rpc("mock_state", { session_id: ids[title], status: "idle", preview: "Here is what I found.", says: { done: { at: Date.now(), took: 134_000 } } });
      };
      await say([[ids["Clean up the backup disk"], {}]]);
      await ended("Refactor the session store");
      await sleep(400);
      t = await tab();
      check(t.signs === "sq-new" && !t.map && /New answer: Here is what I found\.$/.test(t.label), `${shape}: when one has finished there the tab has the sign for new until somebody was in that chat`, t);
      await shot("tabs-done");
      const mosaic = async (i) => { await p.eval(`__mod('lib/workspace.ts').then((m) => m.switchWorkspace(${i}))`); await sleep(400); };
      const line = async (title) => (await rows()).find((r) => r.name === title);
      const press = async (title) => {
        const [x, y] = await p.eval(`__mod('lib/workspace.ts').then((m) => { const id = m.workspace.orderOf(1).find((k) => m.workspace.panes[k].content.sessionId === ${q(ids[title])}), r = document.querySelector('[data-pane-id="' + id + '"]').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })`);
        for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
        await sleep(300);
      };
      await mosaic(1);
      t = await tab();
      check(!t.signs && t.map && (await line("Refactor the session store")).signs.join() === "sq-new", `${shape}: …on the screen its tile says it itself, the tab doesn't; its row still does`, t);
      await sleep(1700);
      await mosaic(0);
      check((await tab()).signs === "sq-new", `${shape}: …to have it on the screen is not to look at it: the tab says it again when the mosaic goes`, await tab());
      await mosaic(1);
      await press("Refactor the session store");
      await mosaic(0);
      check(!(await tab()).signs && !(await line("Refactor the session store")).signs.length, `${shape}: …a press in its tile is`, await tab());
      await mosaic(1);
      // ── what stood on the screen and wasn't touched since was not seen, and passing by isn't seeing ──
      await ended("Clean up the backup disk");
      await sleep(1700);
      await mosaic(0);
      let r = await line("Clean up the backup disk");
      check(r.signs.join() === "sq-new" && r.bold && (await tab()).signs === "sq-new", `${shape}: an answer that came while its tile was in view, touched by nobody, still is new when the tile goes away`, r);
      await mosaic(1);
      await press("Clean up the backup disk");
      await mosaic(0);
      r = await line("Clean up the backup disk");
      check(r.lineAt === null && !r.bold && !(await tab()).signs, `${shape}: …and is none any more after a press in it`, r);
      // Typed into, and the answer is there at once: the person is in it, without another press.
      await mosaic(1);
      await press("Tomato seedlings");
      const box = await p.eval(`__mod('lib/workspace.ts').then((m) => { const id = m.workspace.orderOf(1).find((k) => m.workspace.panes[k].content.sessionId === ${q(ids["Reading list"])}); document.querySelector('[data-pane-id="' + id + '"] .composer textarea').focus({ preventScroll: true }); return m.workspace.focused() === id; })`);
      await p.key("o", "KeyO");
      // (So short a turn has no entry in the bell: its line alone tells that it is over.)
      await rpc("mock_state", { session_id: ids["Reading list"], status: "idle", preview: "Two are left.", says: { done: { at: Date.now(), took: 900 } } });
      await sleep(600);
      r = await line("Reading list");
      check(box && r.lineAt === null && !r.bold && !r.signs.length, `${shape}: …the answer to what somebody just typed there is none, although other tiles are open`, r);
      await ended("Tomato seedlings");
      await sleep(400);
      await mosaic(1);
      await mosaic(0);
      await sleep(1100);
      r = await line("Tomato seedlings");
      check(r.lineAt !== null && r.bold && (await tab()).signs === "sq-new", `${shape}: …but one that was only passed by still is`, r);
    } else {
      await say(busy);
      await p.eval(`__mod('lib/ui.ts').then((m) => m.setOverviewOpen(true))`);
      await p.waitFor(`document.querySelector('.overview .ov-card')`);
      await sleep(400);
      const cards = await p.eval(`[...document.querySelectorAll('.overview .ov-card')].map((c) => { const f = c.querySelector('.ov-foot'); return { name: c.querySelector('.ov-title').textContent, h: f.getBoundingClientRect().height, signs: [...c.querySelectorAll('.sq, .tess')].map((e) => [...e.classList].find((x) => x !== 'sq')).join(), ...(${READ})(f.querySelector('.state-line')) }; })`);
      const card = (title) => cards.find((c) => c.name === title);
      // (Open here, a chat knows itself that no step of it runs now: its own line, its card and its row in the list say no more than that.)
      const asked = words(ids["Clean up the backup disk"]), works = card("Refactor the session store");
      check(card("Clean up the backup disk")?.words === asked.words && works?.words === "Working" && works.more === "3 of 7" && /^12m \d+s$/.test(works.since) && card("Reading list")?.words === undefined && cards.every((c) => c.signs.split(",").length === 1) && new Set(cards.map((c) => c.h)).size === 1,
        `${shape}: the cards of a mosaic's tiles say the same words with the same sign, all in the same place`, cards);
      check(!card("Clean up the backup disk")?.cut && cards.every(whole), `${shape}: …and a card says the whole question, narrow as it is`, cards);
      await shot("overview");
      await p.eval(`__mod('lib/ui.ts').then((m) => m.setOverviewOpen(false))`);
      await sleep(250);
    }
    await say(busy);
    await p.eval(`__mod('lib/mosaicsPage.ts').then((m) => m.openMosaics())`);
    await p.waitFor(`document.querySelector('.mosaics-page .mz-card')`);
    await sleep(400);
    await shot("mosaics");
    const tiles = await p.eval(`[...document.querySelectorAll('.mz-tile')].map((t) => { const words = [...t.querySelectorAll('.mz-tile-text')], end = t.getBoundingClientRect().bottom + 0.5;
      return { name: words[0].textContent, asks: words[1]?.textContent, more: words.length > 2, sign: [...t.querySelectorAll('.sq, .tess')].map((e) => [...e.classList].find((c) => c !== 'sq')).join(), half: words.some((w) => w.getBoundingClientRect().bottom > end || w.clientHeight % 16) }; })`);
    // (On the phone it was opened a moment ago: seen.)
    const tile = (title) => tiles.find((t) => t.name === title);
    check(tile(waits)?.sign === "sq-approval" && [undefined, "Delete 2 folders?"].includes(tile(waits).asks) && tile("Refactor the session store")?.sign === "tess" && tile("Tomato seedlings")?.sign === (phone ? "" : "sq-new") && tile("Reading list")?.sign === "", `${shape}: all mosaics: each tile has the sign of its chat`, tiles);
    check(tiles.every((t) => !t.more && !t.half && (t.asks === undefined || t.name === waits)), `${shape}: all mosaics: a tile is a name, and what it asks where there is room, in whole lines`, tiles);
    check(await p.eval(`[...document.querySelectorAll('.mz-card')].every((c) => c.querySelectorAll('.mz-head :is(.sq, .tess)').length <= 1 && [...c.querySelectorAll('.mz-tile')].every((t) => t.querySelectorAll('.sq, .tess').length <= 1))`), `${shape}: all mosaics: one sign for each mosaic and each tile at most`);
    check(!p.errors.length, `${shape}: no errors`, p.errors);
    ws.close();
    await p.close();
  }
  await onComputer();
  for (const shape of [["phone", 412, 915], ["cover", 344, 882], ["shared Fold", 769, 693]]) {
    await inWindow(...shape);
    await narrowWindow(...shape);
  }
  await narrowHeader();
  finish();
});
