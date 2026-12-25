// What a chat, a note, a file and a scheduled task show, by what a person sees and can
// do there: a note begins with its title, whatever a chat hands over has one kind of card, a chart has round steps
// and a week fits a folded phone, a task and a bot have one short form, what I send looks like what the agent
// sends, and a long message opens and closes without moving what is read. Synthetic content only.
import { SHOTS, check, choose, chosen, device, fillForm, finish, formFields, menuLabels, mock, openMore, run, signIn, sleep, wsClient, written } from "./cdp.mjs";
import { fence } from "../../dev/answer-fixture.mjs";
import { landscape, ridge } from "../../dev/draw-fixture.mjs";

const PANE = ".pane.focused";
const TALK = `${PANE} .transcript`;
const q = JSON.stringify;
const DEVICES = { cover: [344, 882, true, 3], phone: [412, 915, true, 2.625], fold: [693, 769, true, 2], tablet: [1316, 822, true, 2], desktop: [1440, 900, false, 1] };

const until = async (fn, ms = 6000) => {
  for (const end = Date.now() + ms; ; await sleep(60)) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
};
/** In the page as `see`: what a person sees there. */
const SEE = `window.see = {
  /** It has a box and nothing makes it invisible. */
  shown: (e) => !!e && e.getClientRects().length > 0 && e.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
  box: (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; },
  /** The innermost things that say exactly this, in a field or on the page, and can be seen. */
  saying: (words, scope = document) => [...scope.querySelectorAll('*')].filter((e) => (e.matches('input, textarea') ? e.value : e.textContent).trim() === words)
    .filter((e, _, all) => !all.some((x) => x !== e && e.contains(x))).filter((e) => see.shown(e)),
  /** The card something stands on: the first thing around it with an edge of its own, drawn as a border or as a line around it. */
  card: (words, scope = document) => {
    for (let e = see.saying(words, scope)[0]; e && e !== scope; e = e.parentElement) {
      const c = getComputedStyle(e);
      if (((parseFloat(c.borderTopWidth) > 0 && c.borderTopStyle !== 'none') || c.boxShadow !== 'none') && e.clientWidth >= 180) return e;
    }
  },
  /** Something to press, by what it is called. */
  button: (name, scope = document) => [...scope.querySelectorAll('button, [role=button], summary, a')].find((e) => ((e.getAttribute('aria-label') ?? e.textContent).trim() === name || e.textContent.trim() === name) && see.shown(e)),
}`;

async function on(name, theme = "dark") {
  const [w, h, mobile, dpr] = DEVICES[name], p = await device();
  await p.viewport(w, h, mobile, dpr);
  await signIn(p, `Content ${name}`);
  await p.theme(theme);
  await p.eval(SEE);
  return Object.assign(p, { name, w, h, touch: mobile });
}
/** One subject. What it can't get through is one failure, and the next is still looked at. */
async function part(name, p, fn) {
  console.log(`— ${name}`);
  try { await fn(); } catch (e) { check(false, `${name}: gone through to its end`, String(e?.message ?? e).slice(0, 260)); await pic(p, "stopped"); }
}
/** Press what `el` names in the page, with a finger where there is one. It has to be in view already. */
async function press(p, el) {
  const b = await p.eval(`(() => { const e = ${el}; return e ? see.box(e) : null; })()`);
  if (!b) throw Error(`nothing to press: ${el}`);
  await (p.touch ? p.tap(b.cx, b.cy) : p.mouse(b.cx, b.cy));
  return b;
}
const draw = (title, ...turns) => mock("/__mock/draw-chat", { title, turns });
async function open(p, chat, ready = "true") {
  await p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession(${q(chat.session.id)}, { pane: m.workspace.focused() }); })`);
  await p.waitFor(`document.querySelector('${TALK}') && (${ready})`, 15000);
  await sleep(350);
}
/** Scroll the tile that is written in, over its middle. */
const wheel = async (p, deltaY, wait = 350) => {
  const b = await p.eval(`see.box(document.querySelector('${PANE}'))`);
  await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: b.cx, y: b.cy, deltaX: 0, deltaY });
  await sleep(wait);
};
/** The reader goes up: from here on the chat no longer follows its end. */
const up = (p) => p.eval(`document.querySelector('${TALK}').dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }))`);
const pic = (p, name) => p.shot(`${SHOTS}/content-${name}-${p.name}.png`);

// ── a note ─────────────────────────────────────────────────────────────────
const NOTE = "Everything to pack, to order and to ask about before the long weekend at the lake";
async function notes(p, peer) {
  const body = ["First the tent.", ...Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of what we take along.`)].join("\n\n");
  const n = (await peer.rpc("save_note", { title: NOTE, content: body })).result;
  await p.eval(`__mod('lib/notes.ts').then((m) => { m.openNote(${q(n.id)}); })`);
  await p.waitFor(`document.querySelector('${PANE} .cm-content')?.textContent.includes('First the tent')`, 15000);
  await sleep(500);
  const look = () => p.eval(`(() => {
    const pane = document.querySelector('${PANE}'), head = pane.querySelector('.pane-head'), under = see.box(head).bottom;
    const all = see.saying(${q(NOTE)}, pane), title = all.find((e) => !head.contains(e)), line = [...pane.querySelectorAll('.cm-line')].find((e) => /First the tent/.test(e.textContent));
    const css = (e) => getComputedStyle(e), at = (e) => { const b = see.box(e), c = css(e); return { x: Math.round(b.x + parseFloat(c.paddingLeft)), y: Math.round(b.y), bottom: Math.round(b.bottom), size: parseFloat(c.fontSize) }; };
    const x = [...head.querySelectorAll('button')].find((e) => /^Close tile/.test(e.getAttribute('aria-label') ?? '') && see.shown(e));
    return { said: all.some((e) => head.contains(e)), title: title && see.box(title).bottom > under ? { ...at(title), whole: title.scrollWidth <= title.clientWidth + 1 && title.scrollHeight <= title.clientHeight + 1 } : null,
      text: line && at(line), under, words: head.innerText.replace(/\\s+/g, ' ').trim(), x: x && see.box(x) };
  })()`);
  let l = await look();
  const tag = p.name;
  check(l.title && l.title.y >= l.under && l.title.y < l.under + 60 && l.title.bottom <= l.text.y && l.title.size >= 1.4 * l.text.size && Math.abs(l.title.x - l.text.x) <= 1, `${tag}: a note begins with its title, on the page, larger than its text and on the same edge`, l);
  check(l.title?.whole, `${tag}: all of a long title can be read`, l);
  check(l.said, `${tag}: the header says what the note is called`, l);
  check(!/written by|edited by/i.test(l.words), `${tag}: nor who wrote it`, l.words);
  check(!!l.x && l.x.right <= p.w && Math.min(l.x.w, l.x.h) >= (p.touch ? 40 : 24), `${tag}: the tile can be closed from its header`, l.x);
  await pic(p, "note");
  await wheel(p, 700);
  const away = await until(async () => { const x = await look(); return x.said && !x.title ? x : null; }, 2500);
  check(!!away, `${tag}: …also scrolled past its title`, await look());
  await wheel(p, -900);
  check(!!(await until(async () => { const x = await look(); return x.said && x.title ? x : null; }, 2500)), `${tag}: …and back at the top both are there`, await look());
  await p.eval(`__mod('lib/workspace.ts').then((m) => { m.closePane(m.workspace.focused()); })`);
  await sleep(300);
}

// ── one card for what a chat hands over ────────────────────────────────────
async function cards(p, peer) {
  const job = (await peer.rpc("save_job", { job: { id: "", name: "Water the tomatoes", schedule: "0 8 * * 1-5", prompt: "Remind me.", cwd: "/home/demo", enabled: true, permission: "default" } })).result;
  const note = (await peer.rpc("save_note", { title: "Shopping for Friday", content: "- bread" })).result;
  const chat = await draw("Handed over", { q: "Get the weekend ready.", steps: [
    { share: { name: "packing-list.pdf", mime: "application/pdf", size: 48_000 } },
    { tool: "note", args: { action: "create", title: note.title, content: "- bread" }, text: "Wrote it.", details: { note: { id: note.id, title: note.title, version: 1, action: "create" } } },
    { tool: "schedule", args: { action: "create", name: job.name, schedule: job.schedule, prompt: "Remind me." }, text: `Saved job ${job.id} "${job.name}"`, details: { job: { id: job.id, name: job.name, schedule: job.schedule } } },
    { show: "plan", title: "Kitchen plan", html: "<p>Plan</p>", inline: false },
  ], answer: "All four are ready." });
  await open(p, chat, `see.saying('packing-list.pdf').length`);
  const names = ["packing-list.pdf", note.title, job.name, "Kitchen plan"];
  // Also in the first moment, while the code that draws them is on its way.
  const early = await p.eval(`${q(names.slice(0, 3))}.filter((name) => !see.saying(name, document.querySelector('${TALK}')).length)`);
  check(!early.length, `${p.name}: none of them stands there empty, not even for a moment`, early);
  const now = () => p.eval(`(() => { const talk = document.querySelector('${TALK}'); return ${q(names)}.map((name) => {
    const card = see.card(name, talk), said = see.saying(name, talk)[0]; if (!card) return { name, none: true };
    const b = see.box(card), t = see.box(said), c = getComputedStyle(said), icon = card.querySelector('svg'), i = icon && see.box(icon);
    const go = [...card.querySelectorAll('.btn, button')].filter((e) => e !== card && see.shown(e) && !e.contains(said) && e.textContent.trim()).map((e) => ({ says: e.textContent.trim(), h: Math.round(see.box(e).h) }));
    return { name, x: Math.round(b.x), w: Math.round(b.w), h: Math.round(b.h), icon: i && Math.round(i.x - b.x), text: Math.round(t.x - b.x), font: c.fontSize + ' ' + c.fontWeight, go, words: card.innerText.replace(/\\s+/g, ' ') };
  }); })()`);
  const seen = (await until(async () => { const all = await now(); return all.every((c) => c.go?.length) && all; }, 8000)) || (await now());
  const [file] = seen, same = (k) => seen.every((c) => !c.none && c[k] === file[k]);
  check(seen.every((c) => !c.none), `${p.name}: a file, a note, a scheduled task and a whiteboard each get a card`, seen);
  check(same("x") && same("w") && seen.every((c) => !c.none && Math.abs(c.h - file.h) <= 1), `${p.name}: the four cards have one edge, one width and one height`, seen);
  check(same("icon") && same("text") && same("font"), `${p.name}: icon and name stand in the same place, in the same letters`, seen);
  check(seen.every((c) => c.go?.length >= 1 && c.go[0].h === file.go?.[0]?.h), `${p.name}: each has its button, of one height`, seen.map((c) => c.go));
  check(/weekdays at 8:00\s?am/i.test(seen[2].words ?? ""), `${p.name}: the task's card says in words when it runs`, seen[2]);
  check(!/shared in the chat|attached/i.test(file.words ?? ""), `${p.name}: a file's card says what it is, not how it got there`, file.words);
  await pic(p, "cards");
  await press(p, `see.card(${q(job.name)}, document.querySelector('${TALK}'))`);
  check(!!(await until(async () => (await written(p, "Name")) === job.name)), `${p.name}: a press on the task's card opens the task`);
  await p.eval(`__mod('lib/ui.ts').then((m) => { m.setJobEditor(null); })`);
  await sleep(300);
}

// ── charts ─────────────────────────────────────────────────────────────────
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map((d) => d.slice(0, 3));
const WALKED = [8200, 6400, 11900, 7300, 9800, 15400, 4100], PLANNED = [8000, 8000, 8500, 8000, 8000, 12000, 6000];
async function charts(p) {
  const chat = await draw("Charts", { q: "How was my week?", answer: `Here it is.\n\n${fence("chart", { type: "bar", title: "Steps this week", labels: DAYS, series: [{ name: "Walked", data: WALKED }, { name: "Planned", data: PLANNED }] })}\n\nSaturday was the longest.` },
    { q: "And what did it cost?", answer: `This much.\n\n${fence("chart", { type: "bar", title: "Rent and power", labels: ["2023", "2024", "2025"], series: [{ name: "Rent", data: [131_250, 187_400, 243_900] }, { name: "Power", data: [9_100, 11_800, 12_350] }] })}\n\nIt went up.` });
  await open(p, chat, `document.querySelectorAll('${TALK} .answer-chart svg').length >= 2`);
  await sleep(500);
  const seen = await p.eval(`[...document.querySelectorAll('${TALK} .answer-chart')].map((c) => {
    const own = see.box(c), parts = [...c.querySelectorAll('*')].filter((e) => !e.closest('details:not([open])') && see.shown(e));
    const value = (t) => { const m = /^([\\d.,]+)\\s?([KMB]?)$/.exec(t); return m ? Number(m[1].replaceAll(',', '')) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]] ?? 1) : NaN; };
    const steps = [...new Set([...c.querySelectorAll('svg text')].filter((e) => see.shown(e)).map((e) => value(e.textContent.trim())).filter((v) => !Number.isNaN(v)))].sort((a, b) => a - b);
    const days = ${q(DAYS)}.map((d) => parts.find((e) => e.textContent.trim() === d && !e.children.length)).map((e) => e && see.box(e));
    const range = (e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect(); };
    const words = ${q(DAYS)}.map((d) => parts.find((e) => e.textContent.trim() === d && !e.children.length)).map((e) => { if (!e) return null; const r = range(e); return { x: r.x, right: r.right }; });
    return { steps, sideways: parts.filter((e) => e.scrollWidth > e.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(e).overflowX)).length, days: days.filter(Boolean).length,
      inside: words.every((r) => r && r.x >= own.x - 1 && r.right <= own.right + 1), apart: words.every((r, i) => !i || (r && words[i - 1] && r.x >= words[i - 1].right - 0.5)) };
  })`);
  const round = (s) => { const by = s[1] - s[0], m = by / 10 ** Math.floor(Math.log10(by) + 1e-9); return s.length >= 3 && s.length <= 7 && s.every((v, i) => !i || Math.abs(v - s[i - 1] - by) < by / 100) && [1, 2, 5].some((x) => Math.abs(m - x) < 0.01); };
  check(seen.every((c) => round(c.steps)) && seen[0].steps.at(-1) >= 15_400 && seen[1].steps.at(-1) >= 243_900, `${p.name}: a chart's axis goes up in round steps, past its highest value`, seen.map((c) => c.steps));
  const [week] = seen;
  check(week.days === 7 && !week.sideways && week.inside && week.apart, `${p.name}: a week of two series fits, every day named, nothing to push sideways`, week);
  // Wednesday's column says its numbers, for a mouse over it and for a finger's tap.
  await up(p);
  await p.eval(`document.querySelector('${TALK} .answer-chart svg').scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(350);
  const wednesday = await p.eval(`(() => { const c = document.querySelector('${TALK} .answer-chart'), d = [...c.querySelectorAll('*')].find((e) => !e.children.length && !e.closest('details') && e.textContent.trim() === 'Wed'), s = [...c.querySelectorAll('svg')].map((e) => see.box(e)).sort((a, b) => b.h - a.h)[0], b = see.box(d); return { x: b.cx, y: s.y + s.h * 0.6 }; })()`);
  const told = () => p.eval(`[...document.querySelectorAll('${TALK} .answer-chart *')].some((e) => !e.closest('details') && see.shown(e) && !e.matches('svg, svg *') && e.children.length && /11,?900/.test(e.innerText) && /8,?500/.test(e.innerText) && !/15,?400/.test(e.innerText))`);
  if (p.touch) await p.tap(wednesday.x, wednesday.y);
  else await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: wednesday.x, y: wednesday.y });
  check(!!(await until(told, 1500)), `${p.name}: ${p.touch ? "a tap on" : "the mouse over"} a day says both its numbers`);
  await pic(p, "chart");
  if (p.touch) {
    await sleep(500);
    check(await told(), `${p.name}: …and they stay after the finger is gone`);
    await p.tap(p.w / 2, (await p.eval(`see.box([...document.querySelectorAll('${TALK} p')].find((e) => /Here it is/.test(e.textContent))).cy`)));
    check(!!(await until(async () => !(await told()), 1500)), `${p.name}: …until it taps somewhere else`);
  }
}
/** A click into a page an agent drew leaves the app's own keys working. */
async function keys(p) {
  const chat = await draw("Keys", { q: "Draw it.", steps: [{ show: "k", title: "Garden", html: '<button id="b" style="height:80px">Plant</button><input id="i">' }], answer: "Here:\n\n![Garden](board:{k})" });
  await open(p, chat, `document.querySelector('${TALK} iframe')`);
  await p.waitFor(`document.querySelector('${TALK} .ivis-frame-box.ready')`, 12000);
  await sleep(400);
  const f = await p.eval(`(() => { const e = document.querySelector('${TALK} iframe'); e.scrollIntoView({ block: 'center', behavior: 'instant' }); return see.box(e); })()`);
  await sleep(300);
  const at = await p.eval(`see.box(document.querySelector('${TALK} iframe'))`);
  // Its button is pressed and nothing more, its field gets the keyboard.
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.mouse(at.x + 30, at.y + 40);
  await sleep(400);
  check(await p.eval(`document.activeElement?.matches('.composer textarea')`), `${p.name}: a button in a drawing leaves the cursor in the message box`, f);
  await p.mouse(at.x + 150, at.y + 48);
  await sleep(400);
  check(await p.eval(`document.activeElement?.tagName === 'IFRAME'`), `${p.name}: a click into a field of a drawing goes to the drawing`, f);
  await p.key("k", "KeyK", 2, 75);
  check(!!(await until(() => p.eval(`see.shown(document.querySelector('.palette input'))`), 2500)), `${p.name}: Ctrl+K still opens the search after it`);
  await p.eval(`__mod('lib/ui.ts').then((m) => { m.setPaletteOpen(false); })`);
  await sleep(250);
}

// ── a scheduled task's form, and a bot's ───────────────────────────────────
const say = (schedule, name) => ({ id: "", name, schedule, prompt: "Look at the garden.", cwd: "/home/demo", enabled: true, permission: "default" });
const form = `document.querySelector('.form-modal')`;
const editor = (p, id) => p.eval(`Promise.all([__mod('lib/ui.ts'), __mod('lib/store.ts')]).then(([ui, s]) => { ui.openJobEditor(${id ? `{ ...s.state.jobs.find((j) => j.id === ${q(id)}) }` : ""}); })`);
async function forms(p, peer) {
  const jobs = async () => (await peer.rpc("list_jobs", {})).result;
  const tag = p.name;
  await editor(p);
  await p.waitFor(`${form} && see.shown(${form})`, 8000);
  await sleep(500);
  const first = await formFields(p);
  check(first.join("|") === "Remind me to|When", `${tag}: a new task asks what to remind of and when, and nothing else`, first);
  await pic(p, "task-new");
  await press(p, `see.button('AI task', ${form})`);
  await until(async () => (await formFields(p)).includes("Name"));
  const fields = await formFields(p);
  check(fields.join("|") === "Name|What should it do?|When", `${tag}: one an AI works on asks for its name, what to do and when, and nothing else`, fields);
  /** Where Cancel and Save are, and how far from the form's lower right corner. */
  const feet = () => p.eval(`(() => { const f = see.box(${form}); return ['Cancel', 'Save'].map((n) => see.button(n, ${form})).map((e) => { if (!e) return null; const b = see.box(e); return { ...b, corner: [Math.round(f.right - b.right), Math.round(f.bottom - b.bottom)] }; }); })()`);
  const foot = await feet();
  check(foot.every((b) => b && b.y > p.h * 0.5 && b.bottom <= p.h), `${tag}: Cancel and Save are in view without scrolling`, foot);
  await pic(p, "task-new-ai");
  // Missing things are said where they are missing.
  await press(p, `see.button('Save', ${form})`);
  await sleep(350);
  const wrong = await p.eval(`(() => { const e = [...${form}.querySelectorAll('[role=alert]')].find((x) => see.shown(x)), f = ${form}.querySelector('input'); return e && { says: e.textContent, by: Math.round(see.box(e).y - see.box(f).bottom), typing: document.activeElement === f }; })()`);
  check(!!wrong && /name/i.test(wrong.says) && wrong.by >= 0 && wrong.by < 30 && wrong.typing, `${tag}: what is missing is said at its field, ready to be written`, wrong);
  await fillForm(p, "Name", "Look at the frost");
  await fillForm(p, "What should it do?", "Tell me if it freezes tonight.");
  // Every six hours counts from the last run, as the server always did it.
  await choose(p, "How often", "Every few hours", "Every 6 hours");
  check((await chosen(p, "How often")) === "Every 6 hours", `${tag}: "Every 6 hours" is chosen in words`, await chosen(p, "How often"));
  await press(p, `see.button('Save', ${form})`);
  const made = await until(async () => (await jobs()).find((j) => j.name === "Look at the frost"));
  check(made?.schedule === "@every 6h", `${tag}: …and runs six hours after the last run`, made?.schedule);
  await until(() => p.eval(`!${form}`));
  // Tasks from before keep their times to the letter, whatever was looked at in between.
  for (const [code, words, away, back] of [["@every 6h", "Every 6 hours", ["Every day"], ["Every few hours", "Every 6 hours"]], ["0 */6 * * *", "Every 6 hours", ["Weekdays"], ["Every few hours", "Every 6 hours"]], ["00 08 * * MON-FRI", "Weekdays", ["Every day"], ["Weekdays"]]]) {
    const old = (await peer.rpc("save_job", { job: say(code, `Garden ${code}`) })).result;
    await until(() => p.eval(`__mod('lib/store.ts').then((s) => s.state.jobs.some((j) => j.id === ${q(old.id)}))`));
    await editor(p, old.id);
    await p.waitFor(`${form} && see.shown(${form})`, 8000);
    await sleep(350);
    const first = await chosen(p, "How often");
    await choose(p, "How often", ...away);
    await choose(p, "How often", ...back);
    await fillForm(p, "Name", `Garden again ${code}`);
    await press(p, `see.button('Save', ${form})`);
    const kept = await until(async () => (await jobs()).find((j) => j.id === old.id && /again/.test(j.name)));
    check(first === words && kept?.schedule === code, `${tag}: a task saved as "${code}" says "${words}" and keeps running at its times after an edit`, { first, kept: kept?.schedule });
    await until(() => p.eval(`!${form}`));
  }
  // The rest is one press away, and opening it moves nothing above it.
  const one = (await jobs()).find((j) => j.name === "Look at the frost");
  await editor(p, one.id);
  await p.waitFor(`${form} && see.shown(${form})`, 8000);
  await sleep(500);
  const place = () => p.eval(`(() => { const f = ${form}, n = f.querySelector('input'); return [Math.round(see.box(f).y), Math.round(see.box(n).y + n.closest('.form-body, .modal-body').scrollTop)]; })()`);
  const before = await place(), few = (await formFields(p)).length;
  await openMore(p);
  await sleep(350);
  const after = await place(), many = await formFields(p);
  check(many.length > few && ["Model", "Folder", "Ends"].every((f) => many.includes(f)), `${tag}: More holds the rest`, many);
  check(q(before) === q(after), `${tag}: opening it moves nothing above it`, { before, after });
  await pic(p, "task-more");
  // Unsaved edits are not lost by a slip.
  await fillForm(p, "Name", "Look at the snow");
  await p.key("Escape", "Escape", 0, 27);
  check(!!(await until(() => p.eval(`!!see.button('Keep editing') && !!see.button('Discard changes')`), 2500)), `${tag}: leaving with unsaved edits asks first`);
  await press(p, `see.button('Keep editing')`);
  await sleep(350);
  check((await written(p, "Name")) === "Look at the snow", `${tag}: …and Keep editing keeps them`);
  await p.key("Escape", "Escape", 0, 27);
  await until(() => p.eval(`!!see.button('Discard changes')`), 2500);
  await press(p, `see.button('Discard changes')`);
  await until(() => p.eval(`!${form}`));
  check((await jobs()).some((j) => j.id === one.id && j.name === "Look at the frost"), `${tag}: …Discard changes leaves the task as it was`);
  // How the last run went stands first, with its reason, when it wasn't as it should be.
  const broken = (await jobs()).find((j) => j.last_status === "error");
  if (broken) {
    await editor(p, broken.id);
    await p.waitFor(`${form} && see.shown(${form})`, 8000);
    await sleep(500);
    const run = await p.eval(`(() => { const f = ${form}, e = [...f.querySelectorAll('*')].find((x) => !x.children.length && /^Failed/.test(x.textContent) && see.shown(x)), n = f.querySelector('input'); return e && { above: see.box(e).bottom <= see.box(n).y, again: !!see.button('Run now', f) }; })()`);
    check(!!run?.above && run.again, `${tag}: a task whose last run failed says so first, with Run now beside it`, run);
    await pic(p, "task-failed");
    await p.eval(`__mod('lib/ui.ts').then((m) => { m.setJobEditor(null); })`);
    await until(() => p.eval(`!${form}`));
  } else check(false, `${tag}: a task whose last run failed says so first, with Run now beside it`, "no such task here");
  // A bot has the same form: few fields, More, and the same two buttons at the same place.
  await p.eval(`__mod('lib/ui.ts').then((m) => { m.setBotEditor({ id: null }); })`);
  await p.waitFor(`${form} && see.shown(${form})`, 8000);
  await sleep(500);
  await pic(p, "bot-new");
  const low = await p.eval(`[...${form}.querySelectorAll('footer button')].filter(see.shown).map((e) => ({ says: e.textContent.trim(), h: Math.round(see.box(e).h), rows: (() => { const r = document.createRange(); r.selectNodeContents(e); return new Set([...r.getClientRects()].filter((x) => x.width > 2).map((x) => Math.round(x.top / 6))).size; })(), inside: see.box(e).right <= innerWidth && see.box(e).bottom <= innerHeight }))`);
  check(low.length === 3 && low.every((b) => b.rows === 1 && b.inside), `${tag}: a new bot's three buttons are in view, each in one line`, low);
  await p.eval(`__mod('lib/ui.ts').then((m) => { m.setBotEditor(null); })`);
  await until(() => p.eval(`!${form}`));
  const forge = (await peer.rpc("list_bots", {})).result[0];
  await p.eval(`__mod('lib/ui.ts').then((m) => { m.setBotEditor({ id: ${q(forge.id)} }); })`);
  await p.waitFor(`${form} && see.shown(${form})`, 8000);
  await sleep(500);
  const bot = { fields: await formFields(p), foot: await feet(), more: await p.eval(`!!${form}.querySelector('[aria-expanded=false]')`) };
  check(bot.fields.length <= 5 && bot.more && bot.foot.every((b, i) => b && q(b.corner) === q(foot[i].corner) && b.bottom <= p.h), `${tag}: a bot's form is as short, with Cancel and Save where the task's are`, { ...bot, task: foot });
  await pic(p, "bot-edit");
  await p.eval(`__mod('lib/ui.ts').then((m) => { m.setBotEditor(null); })`);
  await sleep(300);
}

// ── what I send ────────────────────────────────────────────────────────────
const CSV = ["Plant,Bed,Planted,Price", ...Array.from({ length: 230 }, (_, i) => `"Tomato, no. ${i + 1}",B${(i % 6) + 1},2026-04-${String((i % 28) + 1).padStart(2, "0")},${(1.5 + i / 10).toFixed(2)}`)].join("\n");
async function mine(p) {
  const tag = p.name, box = `${PANE} .composer`;
  // Attached, not sent yet: a press shows it, its X takes it away.
  const chat = await draw("What I send", { q: "The river, the plants and the offer.", sent: [
    { name: "ridge-flight.webm", mime: "video/webm", data: ridge(), width: 480, height: 270, duration_ms: 8000, sound: "opus" },
    { name: "offer.pdf", mime: "application/pdf", size: 214_000 }, { name: "plants.csv", mime: "text/csv", text: CSV },
  ], answer: "Got all three." },
  { q: "Why does this fail?\n\n```js\nconst beds = plan.beds;\nbeds.forEach(water);\n```\n\nI ran `npm test` before.", answer: "The plan has no beds yet." });
  await open(p, chat, `see.saying('offer.pdf').length`);
  await p.eval(`(() => { const all = new DataTransfer(), raw = Uint8Array.from(atob(${q(landscape())}), (c) => c.charCodeAt(0)); all.items.add(new File([raw], 'river-bend.png', { type: 'image/png' }));
    const input = document.querySelector('${box} input[type=file][multiple]'); input.files = all.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await p.waitFor(`document.querySelector('${box} .attachments img')?.naturalWidth`, 8000);
  await sleep(300);
  const thumbs = () => p.eval(`document.querySelectorAll('${box} .attachments img').length`);
  const large = () => p.eval(`[...document.images].some((i) => !i.closest('.composer, .transcript') && see.shown(i) && see.box(i).w > ${Math.round(p.w * 0.6)})`);
  await press(p, `document.querySelector('${box} .attachments img')`);
  check(!!(await until(large, 2500)) && (await thumbs()) === 1, `${tag}: a press on a picture I attached shows it large, and it stays attached`, { large: await large(), attached: await thumbs() });
  await pic(p, "attached-large");
  await p.key("Escape", "Escape", 0, 27);
  await until(async () => !(await large()), 2500);
  const x = `see.button('Remove river-bend.png', document.querySelector('${box}'))`;
  const target = await p.eval(`(() => { const e = ${x}; return e && see.box(e); })()`);
  check(!!target, `${tag}: it has an X that says what it takes away`);
  if (target) await press(p, x);
  await sleep(300);
  check(!!target && !(await thumbs()) && !(await large()), `${tag}: …and only that removes it`, { attached: await thumbs(), large: await large() });
  if (p.w >= 1000) {
    // Two pictures and two files stand side by side on a computer: nothing to scroll, no bar.
    await p.eval(`(() => { const all = new DataTransfer(), raw = Uint8Array.from(atob(${q(landscape())}), (c) => c.charCodeAt(0));
      for (const [n, t, d] of [['bed-1.png', 'image/png', raw], ['bed-2.png', 'image/png', raw], ['time-lapse.pdf', 'application/pdf', raw], ['seeds.csv', 'text/csv', 'a,b\\n1,2']]) all.items.add(new File([d], n, { type: t }));
      const input = document.querySelector('${box} input[type=file][multiple]'); input.files = all.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const row = `document.querySelector('${box} .attachments')`;
    await until(() => p.eval(`${row}?.children.length === 4`), 6000);
    await sleep(300);
    const fits = await p.eval(`(() => { const r = ${row}; return r && { items: r.children.length, needs: r.scrollWidth, has: r.clientWidth }; })()`);
    check(fits?.items === 4 && fits.needs <= fits.has, `${tag}: two pictures and two files fit beside each other in the message box`, fits);
    await pic(p, "attached-four");
    await p.eval(`document.querySelectorAll('${box} .attachments button[aria-label^="Remove"]').forEach((b) => b.click())`);
    await sleep(200);
  }
  // Sent: my files look and work like the agent's.
  await up(p);
  await p.eval(`document.querySelector('${TALK} .msg-user').scrollIntoView({ block: 'start', behavior: 'instant' })`);
  await sleep(700);
  const film = `document.querySelector('${TALK} .msg-user video')`;
  const player = await until(() => p.eval(`(() => { const v = ${film}; if (!v || v.readyState < 2) return null; const f = see.box(v.closest('.media-frame') ?? v); return { w: Math.round(f.w), shape: f.w / f.h, saves: !!see.button('Save', v.closest('.shared-media') ?? document) }; })()`), 9000);
  check(!!player && player.w > 150 && Math.abs(player.shape - 16 / 9) < 0.05, `${tag}: my own video is a picture that plays, in its shape`, player);
  if (player) {
    await p.eval(`${film}.closest('.shared-media').querySelector('.vp-big').click()`);
    check(!!(await until(() => p.eval(`${film}.currentTime > 0.2`), 6000)), `${tag}: …and it plays right there`);
    await p.eval(`${film}.pause()`);
  } else check(false, `${tag}: …and it plays right there`);
  const own = await p.eval(`['offer.pdf', 'plants.csv'].map((n) => { const e = see.card(n, document.querySelector('${TALK}')); return e && { h: Math.round(see.box(e).h), save: [...e.querySelectorAll('button')].some((b) => see.shown(b) && /^Save/.test(b.getAttribute('aria-label') ?? b.textContent)), words: e.innerText.replace(/\\s+/g, ' ') }; })`);
  check(own.every((c) => c?.save), `${tag}: my files are cards with Save`, own);
  await pic(p, "own-files");
  // A table is a table.
  await p.eval(`see.card('plants.csv', document.querySelector('${TALK}'))?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(300);
  await press(p, `see.saying('plants.csv', document.querySelector('${TALK}'))[0]`);
  const table = () => p.eval(`(() => { const t = document.querySelector('.file-tile table'); return t && see.shown(t) ? { head: [...t.querySelectorAll('th')].map((e) => e.textContent), rows: t.querySelectorAll('tbody tr').length, first: [...t.querySelectorAll('tbody tr:first-child td')].map((e) => e.textContent), right: getComputedStyle(t.querySelector('tbody td:last-child')).textAlign } : null; })()`);
  let t = await until(table, 6000);
  check(!!t && t.head.join() === "Plant,Bed,Planted,Price" && t.first[0] === "Tomato, no. 1" && t.first.length === 4 && /right|end/.test(t.right), `${tag}: a .csv opens as the table it is, its numbers to the right`, t);
  await pic(p, "csv");
  if (t) {
    check(await until(() => p.eval(`/\\b230 rows\\b/.test(document.querySelector('.file-tile .pane-head').innerText)`), 3000), `${tag}: …and its rows are counted without the names on top`, await p.eval(`document.querySelector('.file-tile .pane-head').innerText`));
    // Looking for something keeps the rows that have it, also those further down than what is drawn, and says how many.
    const lines = () => p.eval(`[...document.querySelectorAll('.file-tile tbody tr')].map((r) => r.children[0].textContent)`);
    const heads = () => p.eval(`[...document.querySelectorAll('.file-tile th')].map((e) => Math.round(see.box(e).w))`);
    const cols = await heads(), says = () => p.eval(`document.querySelector('.file-tile .find-count')?.textContent ?? null`);
    // (In the header where there is room for it, else in the menu.)
    if (await p.eval(`!!see.button('Find in file', document.querySelector('.file-tile'))`)) await press(p, `see.button('Find in file', document.querySelector('.file-tile'))`);
    else {
      await press(p, `see.button('File options', document.querySelector('.file-tile'))`);
      await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 3000);
      await sleep(250);
      await press(p, `[...document.querySelectorAll('.menu-pop .menu-item')].find((e) => /^Find/.test(e.textContent))`);
    }
    await p.waitFor(`document.activeElement?.closest('.file-tile .find-bar')`, 4000);
    await p.eval(`document.activeElement.select()`);
    await p.type("no. 229");
    let rows = await until(async () => { const l = await lines(); return l.length === 1 && l; }, 2500);
    check(rows?.[0] === "Tomato, no. 229" && (await says()) === "1 row", `${tag}: looked for in the table, the row that has it stays, and the table stays one`, { rows: (await lines()).slice(0, 3), says: await says() });
    await p.eval(`document.activeElement.select()`);
    await p.type("no. 12");
    rows = await until(async () => { const l = await lines(); return l.length === 11 && l; }, 2500);
    const marked = await p.eval(`[...(CSS.highlights?.get('find') ?? []), ...(CSS.highlights?.get('find-at') ?? [])].filter((r) => document.querySelector('.file-tile tbody')?.contains(r.startContainer)).map(String)`);
    check(!!rows && (await says()) === "11 rows" && marked.length >= 11 && marked.every((m) => m === "no. 12") && q(await heads()) === q(cols), `${tag}: …every one of them, the words marked, no column moved`, { says: await says(), marked: marked.length, was: cols, now: await heads() });
    await pic(p, "csv-found");
    await press(p, `see.button('Close find', document.querySelector('.file-tile'))`);
    check(!!(await until(async () => (await lines()).length === 200, 2500)) && !(await says()), `${tag}: …and all rows are back when it is closed`, (await lines()).length);
    // A press on a name sorts by it: up, down, then as the file has it. Numbers by their size.
    const name = `[...document.querySelectorAll('.file-tile th')].find((e) => e.textContent === 'Price')`, prices = [];
    await p.eval(`${name}?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })`);
    for (let i = 0; i < 3; i++) {
      await press(p, name);
      await sleep(200);
      prices.push(await p.eval(`[${name}.getAttribute('aria-sort'), ...[...document.querySelectorAll('.file-tile tbody tr')].slice(0, 2).map((r) => r.children[3].textContent)].join(' ')`));
      if (i === 1) await pic(p, "csv-sorted");
    }
    check(q(prices) === q(["ascending 1.50 1.60", "descending 24.40 24.30", "none 1.50 1.60"]) && q(await heads()) === q(cols), `${tag}: a press on a column's name sorts by it, up, down, then as it was, and no column moves`, { prices, was: cols, now: await heads() });
    await p.eval(`see.button('Show more rows')?.click()`);
    t = await until(async () => { const x = await table(); return x?.rows === 230 ? x : null; }, 3000);
    check(t?.rows === 230, `${tag}: …the first rows at once, the rest on a press`, await table());
    await p.eval(`document.querySelector('.file-tile [aria-label="File options"]').click()`);
    await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 3000);
    rows = await menuLabels(p);
    await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item')].find((e) => e.textContent.includes('Show the text'))?.click()`);
    check(!!(await until(() => p.eval(`!document.querySelector('.file-tile table') && /"Tomato, no\\. 1",B1/.test(document.querySelector('.file-tile .cm-content, .file-tile pre')?.textContent ?? '')`), 4000)), `${tag}: …and its text is in the menu`, rows);
  }
  await p.eval(`__mod('lib/workspace.ts').then((m) => { const f = m.workspace.order().find((id) => m.workspace.panes[id].content.type === 'file'); if (f) m.closePane(f); })`);
  await sleep(300);
  // Code in my own words is drawn as code.
  const code = await p.eval(`(() => { const m = [...document.querySelectorAll('${TALK} .msg-user')].at(-1), b = m.querySelector('pre'), i = [...m.querySelectorAll('code')].find((e) => !e.closest('pre')); return { block: b?.innerText.trim().split('\\n').length, mono: b && /mono/i.test(getComputedStyle(b.querySelector('code') ?? b).fontFamily), word: i?.textContent, marks: m.innerText.includes(String.fromCharCode(96)) }; })()`);
  check(code.block === 2 && code.mono && code.word === "npm test" && !code.marks, `${tag}: code in my message is drawn as code, without its marks`, code);
}
/** A picture that is saved keeps its name, and the button says that it was. */
async function saved(p) {
  const id = (await p.eval(`__mod('lib/store.ts').then((s) => s.api.createSession({}).then((c) => c.id))`));
  await p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession(${q(id)}, { pane: m.workspace.focused() }); })`);
  await p.waitFor(`document.querySelector('${PANE} .composer textarea')`, 10000);
  await p.eval(`(() => { const all = new DataTransfer(), raw = Uint8Array.from(atob(${q(landscape())}), (c) => c.charCodeAt(0)); all.items.add(new File([raw], 'river-bend.png', { type: 'image/png' }));
    const input = document.querySelector('${PANE} .composer input[type=file][multiple]'); input.files = all.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await p.waitFor(`document.querySelector('${PANE} .composer .attachments img')`, 8000);
  await p.click(`${PANE} .composer textarea`);
  await p.type("Here is the river.");
  await p.click(`${PANE} .composer [aria-label="Send"]`);
  // Read by the agent, and its reply is over: until then the message is drawn anew.
  await p.waitFor(`document.querySelector('${TALK} .msg-user[data-seq] img')?.naturalWidth`, 15000);
  await p.waitFor(`__mod('lib/store.ts').then((s) => s.state.sessions[${q(id)}].info.status === 'idle')`, 20000);
  await sleep(500);
  await up(p);
  await p.eval(`document.querySelector('${TALK} .msg-user img').scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(300);
  const under = await p.eval(`(() => { const b = see.box(document.querySelector('${TALK} .msg-user img')); return document.elementFromPoint(b.cx, b.cy)?.outerHTML.slice(0, 90); })()`);
  await press(p, `document.querySelector('${TALK} .msg-user img')`);
  if (!(await until(() => p.eval(`!!see.button('Save picture')`), 6000))) throw Error(`a press on my picture did not open it: ${under}`);
  const name = await p.eval(`new Promise((done) => { const was = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = was; done(this.download); }; see.button('Save picture').click(); setTimeout(() => done(null), 4000); })`);
  check(name === "river-bend.png", `${p.name}: a picture of mine is saved under its own name`, name);
  check(!!(await until(() => p.eval(`see.saying('Saved in Downloads').length > 0`), 2500)), `${p.name}: …and it says where it is`);
  await pic(p, "saved");
  await p.key("Escape", "Escape", 0, 27);
}

/** From Send until the agent has read it, the card of my file says in every frame which file it is. */
async function sent(p) {
  const box = `${PANE} .composer`, id = await p.eval(`__mod('lib/store.ts').then((s) => s.api.createSession({}).then((c) => c.id))`);
  await p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession(${q(id)}, { pane: m.workspace.focused() }); })`);
  await p.waitFor(`document.querySelector('${box} textarea')`, 10000);
  // The server takes its time to say which copies the chat has.
  await mock("/__mock/file-pace", { list: 700 });
  try {
    await p.eval(`(() => { const all = new DataTransfer(); all.items.add(new File(['%PDF-1.7 the offer'], 'offer.pdf', { type: 'application/pdf' }));
      const input = document.querySelector('${box} input[type=file][multiple]'); input.files = all.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await p.waitFor(`document.querySelector('${box} .attachments')?.innerText.includes('offer.pdf')`, 8000);
    await p.click(`${box} textarea`);
    await p.type("Is this a good offer?");
    await p.eval(`(() => { const all = window.__said = []; window.__watch = true; (function look() {
      if (!window.__watch) return;
      const m = [...document.querySelectorAll('${TALK} .msg-user')].at(-1), says = m && m.innerText.includes('offer.pdf');
      if (m) all.at(-1)?.[0] === says ? all.at(-1)[1]++ : all.push([says, 1]);
      requestAnimationFrame(look);
    })(); })()`);
    await p.click(`${box} [aria-label="Send"]`);
    const saves = () => p.eval(`[...see.saying('offer.pdf', document.querySelector('${TALK}'))[0]?.closest('.msg-user')?.querySelectorAll('button') ?? []].some((b) => see.shown(b) && /^Save/.test(b.getAttribute('aria-label') ?? b.textContent.trim()))`);
    check(!!(await until(saves, 15000)), `${p.name}: a file I sent has its Save once it was read`);
    const said = await p.eval(`(() => { window.__watch = false; return window.__said; })()`);
    check(said.length === 1 && said[0][0] && said[0][1] > 20, `${p.name}: …and in every frame until then its card says which file it is`, said);
  } finally { await mock("/__mock/file-pace", {}); }
}

// ── a long message of mine ─────────────────────────────────────────────────
const lines = (n) => Array.from({ length: n }, (_, i) => `Row ${i + 1}: what we planted there.`).join("\n");
const talk = (n) => Array.from({ length: n }, (_, i) => `Paragraph ${i + 1} of the answer, with enough words in it to fill a line or two on a small screen.`).join("\n\n");
async function long(p) {
  const chat = await draw("A long message", { q: "Before it.", answer: talk(6) }, { q: lines(20), answer: talk(8) }, { q: lines(70), answer: talk(8) });
  await open(p, chat, `document.querySelectorAll('${TALK} .msg-user').length >= 3`);
  const text = (i) => `document.querySelectorAll('${TALK} .msg-user')[${i}]`;
  /** Where words of the page are, to a tenth of a pixel. */
  const where = (words) => `(() => { const w = document.createTreeWalker(document.querySelector('${TALK}'), NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { const at = n.data.indexOf(${q(words)}); if (at < 0) continue; const r = document.createRange(); r.setStart(n, at); r.setEnd(n, at + ${words.length}); return Math.round(r.getBoundingClientRect().top * 10) / 10; } return null; })()`;
  /** Press the message's button with a finger and watch the words in every frame: how far they ever were from where they stood. */
  const pressed = async (i, words) => {
    const name = await p.eval(`${text(i)}.querySelector('button[aria-expanded]')?.textContent.trim() ?? null`);
    const from = await p.eval(where(words)), high = await p.eval(`see.box(${text(i)}).h`);
    await p.eval(`(() => { const o = window.__far = []; window.__watch = true; (function look() { if (!window.__watch) return; const y = ${where(words)}; if (y !== null) o.push(y); requestAnimationFrame(look); })(); })()`);
    await press(p, `${text(i)}.querySelector('button[aria-expanded]')`);
    await sleep(700);
    const far = await p.eval(`(() => { window.__watch = false; return Math.max(...window.__far.map((y) => Math.abs(y - ${from}))); })()`);
    return { name, from, to: await p.eval(where(words)), far, grew: Math.round((await p.eval(`see.box(${text(i)}).h`)) - high) };
  };
  /** Reading there: the message's beginning `below` the top of the chat. */
  const to = async (el, below) => {
    await up(p);
    for (let k = 0; k < 4; k++) {
      const by = await p.eval(`(() => { const t = see.box(document.querySelector('${TALK}')); return Math.round(see.box(${el}).y - t.y - ${below}) || 0; })()`);
      if (Math.abs(by) <= 2) break;
      await wheel(p, by, 300);
    }
    await sleep(250);
  };
  const button = `${text(2)}.querySelector('button[aria-expanded]')`;
  await to(text(2), 60);
  const cut = await p.eval(`(() => { const m = ${text(2)}, t = see.box(m); return { h: Math.round(t.h), says: ${button}?.textContent.trim() ?? null }; })()`);
  check(cut.says === "Show all" && cut.h < p.h * 0.55, `${p.name}: a long message of mine shows its first lines and "Show all"`, cut);
  await pic(p, "long");
  let r = await pressed(2, "Row 4:");
  check(r.name === "Show all" && r.grew > 500 && Math.abs(r.to - r.from) <= 1 && r.far <= 1, `${p.name}: a tap on Show all opens it downwards, the row being read stays where it is in every frame`, r);
  await pic(p, "long-open");
  // Folded from its foot, far below its beginning: the button and the answer under it stay.
  await to(button, Math.round(p.h * 0.55));
  r = await pressed(2, "Paragraph 1 of the answer");
  const foot = await p.eval(`see.box(${button}).y`);
  check(r.name === "Show less" && r.grew < -500 && foot > 0 && foot < p.h, `${p.name}: Show less folds it again, its button still in view`, { ...r, foot });
  await sleep(200);
  // The answer under it is the last of the three with these words.
  await to(button, Math.round(p.h * 0.55));
  await press(p, button);
  await sleep(600);
  await to(button, Math.round(p.h * 0.55));
  const under = `[...document.querySelectorAll('${TALK} .msg-assistant')].at(-1)`, y0 = await p.eval(`see.box(${under}).y`), b0 = await p.eval(`see.box(${button}).y`);
  await press(p, button);
  await sleep(600);
  const y1 = await p.eval(`see.box(${under}).y`), b1 = await p.eval(`see.box(${button}).y`);
  check(Math.abs(y1 - y0) <= 1 && Math.abs(b1 - b0) <= 1, `${p.name}: …and neither the button nor the answer under it moves`, { answer: [y0, y1], button: [b0, b1] });
  // One whose beginning is in view as well: its text stays, opening and folding.
  await to(text(1), 40);
  r = await pressed(1, "Row 4:");
  const all = r;
  await sleep(300);
  r = await pressed(1, "Row 4:");
  check(all.name === "Show all" && Math.abs(all.to - all.from) <= 1 && all.far <= 1, `${p.name}: a shorter one opens where it stands`, all);
  check(r.name === "Show less" && r.grew < -100 && Math.abs(r.to - r.from) <= 1 && r.far <= 1, `${p.name}: …and folds with its first lines where they are`, r);
}

// ── more tiles than fit ─────────────────────────────────────────────────────────
async function tiles(p, peer) {
  for (let i = 0; i < 9; i++) await peer.rpc("save_note", { title: `Tile ${i + 1}`, content: "x" });
  const ids = (await peer.rpc("list_notes", {})).result.filter((n) => /^Tile \d/.test(n.title)).slice(0, 9).map((n) => n.id);
  const { said, tiles, chat, full } = await p.eval(`(async () => { const [w, n] = await Promise.all([__mod('lib/workspace.ts'), __mod('lib/notes.ts')]); const words = () => [...document.querySelectorAll('.toast')].map((e) => e.innerText.replace(/\\s+/g, ' ').trim()); for (const id of ${q(ids)}) n.openNote(id); await new Promise((r) => setTimeout(r, 400)); n.openNote(${q(ids[0])}); const before = words(); const chat = w.openPane({ type: 'chat', sessionId: null }); await new Promise((r) => setTimeout(r, 400)); const said = words().filter((t) => !before.includes(t)), tiles = w.workspace.order(), at = w.workspace.active(); w.newWorkspace(); const other = w.openPane({ type: 'chat', sessionId: null }); w.moveToWorkspace(other, at); await new Promise((r) => setTimeout(r, 400)); return { said, tiles, chat, full: words().filter((t) => !before.includes(t)) }; })()`);
  check(!said.length && tiles.length === 9 && tiles.includes(chat), `${p.name}: one more than nine opens in the place of the one looked at, and nothing is said`, { said, tiles, chat });
  check(full.length === 1 && /^Mosaic \d is full/.test(full[0]), `${p.name}: a tile moved to where nine stand is told why it stays`, full);
}

run(async () => {
  await mock("/__mock/reset");
  const peer = await wsClient("Content peer");
  const only = process.env.ONLY?.split(","), wants = (name) => !only || only.includes(name);
  const plan = {
    cover: [["a note", notes], ["cards", cards], ["charts", charts], ["forms", forms], ["what I send", mine], ["sending", sent], ["a long message", long]],
    phone: [["a long message", long], ["cards", cards], ["charts", charts]],
    fold: [["a note", notes], ["forms", forms]],
    tablet: [["a long message", long], ["what I send", mine], ["more tiles than fit", tiles]],
    desktop: [["a note", notes], ["cards", cards], ["charts", charts], ["keys", keys], ["forms", forms], ["what I send", mine], ["sending", sent], ["saving", saved], ["more tiles than fit", tiles]],
  };
  for (const [name, parts] of Object.entries(plan)) {
    if (!wants(name)) continue;
    // (The tiles of one device are the next one's too.)
    await mock("/__mock/mosaics/reset");
    const p = await on(name, name === "fold" || name === "phone" ? "light" : "dark");
    for (const [title, fn] of parts) await part(`${name}, ${title}`, p, () => fn(p, peer));
    check(p.errors.length === 0, `${name}: no page errors`, p.errors);
    await p.close();
  }
  peer.close();
  finish();
});
