// A reminder is a reminder: one says what and when, and it comes, without a word about agents, models or cron. Also what
// a scheduled task says of itself: when it comes next, how its last run went, that an answer waits.
import { SHOTS, check, choose, chosen, device, fillForm, finish, formFields, mock, openChoice, openMore, run, signIn, sleep, wsClient, written } from "./cdp.mjs";

const q = JSON.stringify;
const form = ".job-editor-view";
const ui = (p, code) => p.eval(`__mod('lib/ui.ts').then(m => { m.${code} })`);
const said = (p, selector) => p.eval(`(document.querySelector(${q(selector)})?.innerText ?? '').replace(/\\s+/g, ' ').trim()`);
const under = (p) => said(p, `${form} .job-next-runs`);
const row = (name) => `[...document.querySelectorAll('.sidebar .srow')].find((r) => r.querySelector('.srow-title')?.textContent === ${q(name)} && r.getClientRects().length)`;
/** The second line of a task's row, with its sign. */
const line = (p, name) => p.eval(`((r) => { const l = r?.querySelector('.state-line'); return l && { words: l.innerText.replace(/\\s+/g, ' ').trim(), sign: l.dataset.state ?? '', news: r.classList.contains('news') }; })(${row(name)})`);
const kinds = (p) => p.eval(`[...document.querySelectorAll('${form} .form-kind button')].map((b) => (b.getAttribute('aria-checked') === 'true' ? '*' : '') + b.textContent.trim())`);
const kind = (p, name) => p.clickText(`${form} .form-kind button`, name);
const save = async (p) => {
  await p.click(`${form} button[type=submit]`);
  await p.waitFor(`!document.querySelector('${form}')`, 5000);
};
const toasts = (p) => p.eval(`[...document.querySelectorAll('.toast')].map((t) => t.innerText.replace(/\\s+/g, ' ').trim())`);
const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-"); };
const jobs = async (c) => (await c.rpc("list_jobs")).result;
const list = async (p) => {
  await p.eval(`__mod('components/Sidebar.tsx').then((m) => m.revealSidebarTab('jobs'))`);
  await p.waitFor(`[...document.querySelectorAll('.sidebar .sb-panel-head')].some((e) => e.getClientRects().length)`);
};
const open = async (p, job) => {
  await ui(p, "setDrawerOpen(false)");
  await ui(p, `openJobEditor(${job ? q(job) : ""})`);
  await p.waitFor(`document.querySelector('${form} .when')`);
};
const picture = async (p, name) => {
  await p.eval("document.fonts.ready.then(() => true)");
  await sleep(300);
  await p.shot(`${SHOTS}/reminder-${name}.png`);
};

/** What a person does first: "every day at 8, water the plants", then one for a single day. */
async function first(tag, w, h, touch, theme) {
  await mock("/__mock/reset");
  const c = await wsClient(`Reminders ${tag}`), p = await device();
  await p.viewport(w, h, touch, touch ? 2 : 1);
  await signIn(p, `Reminders ${tag}`);
  await p.theme(theme);
  await open(p);
  check((await formFields(p)).join() === "Remind me to,When", `${tag}: a new task asks what to remind of, and when`, await formFields(p));
  check((await kinds(p)).join() === "*Reminder,AI task,Command", `${tag}: a reminder comes first, work for an AI and a command beside it`, await kinds(p));
  check(!(await p.eval(`document.querySelector('${form} .form-more-sum')?.innerText`)), `${tag}: nothing is said of a model, a folder or a permission`, await said(p, `${form} .form-more-line`));
  await p.click(`${form} button[type=submit]`);
  await p.waitFor(`document.querySelector('${form} .field-wrong')`, 3000).catch(() => {});
  check((await said(p, form)).includes("Say what to remind you of."), `${tag}: an empty one says what is missing`, await said(p, form));
  await fillForm(p, "Remind me to", "Water the plants");
  await choose(p, "How often", "Every day");
  await fillForm(p, "Time", "08:00");
  await p.waitFor(`document.querySelector('${form} .job-next-runs')?.innerText.startsWith('Next: ')`, 5000).catch(() => {});
  const soon = `${new Date().getHours() < 8 ? "today" : "tomorrow"}`;
  check(await under(p) === `Next: ${soon} at 8:00 AM`, `${tag}: it says when it comes first, with the day`, await under(p));
  const side = await p.eval(`((b) => b.scrollWidth - b.clientWidth)(document.querySelector('${form} .form-body'))`);
  check(side <= 1, `${tag}: the form fits its width`, side);
  await picture(p, `form-${tag}`);
  await save(p);
  const made = (await jobs(c)).find((j) => j.name === "Water the plants");
  check(made?.reminder === true && made.prompt === "Water the plants" && made.schedule === "0 8 * * *" && !made.model, `${tag}: it is saved as a reminder with those words and no model`, made);
  await p.waitFor(`document.querySelector('.toast')`, 3000).catch(() => {});
  check((await toasts(p)).some((t) => t === `Saved: every day at 8:00 AM, next ${soon}`), `${tag}: the notice says when it comes`, await toasts(p));

  // One for a single day: the first of the choices, with its date and time beside each other.
  await open(p);
  await openChoice(p, "How often");
  const often = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item .menu-label')].map((e) => e.textContent)`);
  check(often[0] === "Once", `${tag}: "Once" comes first in "How often"`, often);
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await p.waitFor(`!document.querySelector('.menu-pop')`, 3000);
  await choose(p, "How often", "Once");
  await fillForm(p, "Remind me to", "Call the plumber");
  await fillForm(p, "Date", day(1));
  await fillForm(p, "Time", "12:30");
  const tops = await p.eval(`['Date', 'Time'].map((l) => Math.round(document.querySelector('${form} .when input[aria-label="' + l + '"]').getBoundingClientRect().top))`);
  check(tops[0] === tops[1], `${tag}: its date and its time stand beside each other`, tops);
  await p.waitFor(`document.querySelector('${form} .job-next-runs')?.innerText.includes('12:30')`, 5000).catch(() => {});
  await picture(p, `once-${tag}`);
  await fillForm(p, "Date", day(-1));
  await p.waitFor(`!document.querySelector('${form} .job-next-runs')?.innerText.includes('12:30')`, 4000).catch(() => {});
  await sleep(300);
  await p.click(`${form} button[type=submit]`);
  await sleep(400);
  check((await said(p, form)).includes("That time has passed. Choose a later one."), `${tag}: a time that has passed is said at the field`, await said(p, `${form} .field-wrong`));
  await fillForm(p, "Date", day(1));
  await p.waitFor(`!document.querySelector('${form}').innerText.includes('has passed')`, 4000).catch(() => {});
  check(!(await said(p, form)).includes("has passed"), `${tag}: with a later one that goes`);
  await save(p);
  check((await toasts(p)).some((t) => t.includes("Saved: tomorrow at 12:30 PM")), `${tag}: saved, it says for when`, await toasts(p));
  const once = (await jobs(c)).find((j) => j.name === "Call the plumber");
  check(once?.schedule === `@once ${day(1)} 12:30` && once.reminder === true && once.next_run === new Date(`${day(1)}T12:30`).getTime(), `${tag}: it is saved for that minute`, once);
  await list(p);
  await p.waitFor(row(once.name));
  const says = [(await line(p, once.name))?.words, await p.eval(`${row(once.name)}.querySelector('.srow-meta').innerText`)];
  check(says[0] === "Once at 12:30 PM" && says[1].replace(/^Next run\s*/, "") === await p.eval(`__mod('lib/when.ts').then((m) => m.when(${once.next_run}, true))`), `${tag}: its row says the day and the time`, says);
  await picture(p, `list-${tag}`);
  // It came: it is done, not broken, not paused, and nothing more is said of it.
  await c.rpc("mock_job_due", { id: once.id });
  await p.waitFor(`${row(once.name)}?.innerText.includes('Done')`, 4000).catch(() => {});
  const gone = await p.eval(`${row(once.name)}.innerText.replace(/\\s+/g, ' ').trim()`);
  check(/\bDone\b/.test(gone) && !/Paused|ended|ended/i.test(gone) && !(await line(p, once.name)).sign, `${tag}: afterwards it stands as done`, gone);
  check(!(await p.eval(`document.querySelector('.sidebar')?.innerText ?? ''`)).includes("ended"), `${tag}: that a single one is over is no news`);
  await p.eval(`(${row(once.name)}).querySelector('.srow-main').click()`);
  await p.waitFor(`document.querySelector('${form} .when')`);
  check(await said(p, `${form} .job-enabled`) === "Done" && (await under(p)) === "Done", `${tag}: opened, it says so too`, [await said(p, `${form} .job-enabled`), await under(p)]);
  await fillForm(p, "Date", day(3));
  await p.waitFor(`document.querySelector('${form} .job-next-runs')?.innerText.startsWith('Next: ')`, 5000).catch(() => {});
  check(await said(p, `${form} .job-enabled`) === "On", `${tag}: with another date it comes again`, await said(p, `${form} .job-enabled`));
  await save(p);
  check((await jobs(c)).find((j) => j.id === once.id).enabled, `${tag}: and is saved as such`);

  // Left open until the time it says is over, the form says the one after it.
  await open(p);
  await fillForm(p, "Remind me to", "Count the register");
  await choose(p, "How often", "Every day");
  const at = new Date(Date.now() + 10 * 60_000);
  at.setSeconds(0, 0);
  await fillForm(p, "Time", `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`);
  const clock = await p.eval(`__mod('lib/when.ts').then((m) => m.timeOf(${at.getTime()}))`);
  await p.waitFor(`document.querySelector('${form} .job-next-runs')?.innerText.endsWith(${JSON.stringify(`at ${clock}`)})`, 5000).catch(() => {});
  const first = await under(p), later = at.getTime() - Date.now() + 44_000;
  await mock(`/__mock/ahead?ms=${later}`);
  // (As if they had been away until then: back in front, the page looks at its clock.)
  await p.eval(`(() => { const real = Date.now.bind(Date); Date.now = () => real() + ${later}; document.dispatchEvent(new Event('visibilitychange')); })()`);
  await p.waitFor(`document.querySelector('${form} .job-next-runs')?.innerText === ${JSON.stringify(`Next: tomorrow at ${clock}`)}`, 3000).catch(() => {});
  check(first === `Next: ${at.getDate() === new Date().getDate() ? "today" : "tomorrow"} at ${clock}` && await under(p) === `Next: tomorrow at ${clock}`, `${tag}: a form left open says the next time once the first one is over`, [first, await under(p)]);
  check(!p.errors.length, `${tag}: no browser exceptions`, p.errors);
  c.close();
  await p.close();
}

/** The other times: the last day of the month, the months a day leaves out, one's own code in words. */
async function times() {
  await mock("/__mock/reset");
  const c = await wsClient("Times"), p = await device();
  await p.viewport(412, 892, true, 2);
  await signIn(p, "Times");
  await open(p);
  await fillForm(p, "Remind me to", "Pay the bill");
  await choose(p, "How often", "Every month");
  const pick = async (text) => {
    await p.eval(`(() => { const b = document.querySelector('${form} .when-date'); b.scrollIntoView({ block: 'center' }); b.click(); })()`);
    await p.waitFor(`document.querySelector('.when-dates-grid')`);
    await sleep(250);
    if (text === "Last day") await picture(p, "last-day");
    await p.clickText(".when-dates-grid button", text);
    await p.waitFor(`!document.querySelector('.when-dates-grid')`);
    await p.waitFor(`document.querySelector('${form} .job-next-runs')?.innerText.startsWith('Next: ')`, 4000).catch(() => {});
  };
  for (const [d, left] of [["28", ""], ["29", "in February only in leap years"], ["30", "not in February"], ["31", "not in Feb, Apr, Jun, Sep and Nov"]]) {
    await pick(d);
    const words = await under(p), after = words.split(" · ")[1] ?? "";
    check(after === left, `the ${d}th says ${left ? `which months it leaves out` : "nothing more"}`, words);
  }
  await pick("Last day");
  check((await under(p)).split(" · ").length === 1 && await chosen(p, "Day of the month") === "last day", "the last day leaves out none", [await under(p), await chosen(p, "Day of the month")]);
  await save(p);
  const bill = (await jobs(c)).find((j) => j.name === "Pay the bill"), next = new Date(bill.next_run), after = new Date(bill.next_run + 86_400_000);
  check(bill.schedule === "0 9 L * *" && after.getDate() === 1, "the server knows which day that is", [bill.schedule, String(next)]);

  await open(p, bill);
  await choose(p, "How often", "Custom");
  check((await under(p)).startsWith("Every month on the last day at 9:00 AM · Next: "), "Custom says in words what its code means", await under(p));
  for (const code of ["*/20 9-17 * * 1-5", "0 8,20 * * *", "15 6 1,15 * *"]) {
    await fillForm(p, "Schedule expression", code);
    await p.waitFor(`document.querySelector('${form} .job-next-runs')?.innerText.includes('Next: ')`, 4000).catch(() => {});
    check(!/custom/i.test(await under(p)) && (await under(p)).includes("Next: "), `also of ${code}`, await under(p));
  }
  await fillForm(p, "Schedule expression", "61 8 * * *");
  await sleep(200);
  check((await under(p)) === "That isn’t a time I understand", "a mistake is said while one writes", await under(p));
  await p.click(`${form} button[type=submit]`);
  await sleep(300);
  check(await p.eval(`!!document.querySelector('${form}')`) && (await said(p, form)).split("That isn’t a time I understand").length === 2, "it isn't saved, and that stands there once", await said(p, `${form} .field-wrong`));
  await picture(p, "mistake");
  await fillForm(p, "Schedule expression", "0 8 * * 1-5");
  await p.waitFor(`document.querySelector('${form} .job-next-runs')?.innerText.includes('Next: ')`, 4000).catch(() => {});
  check((await under(p)).startsWith("Weekdays at 8:00 AM · Next: ") && !(await said(p, form)).includes("understand"), "corrected, the words are there and the mistake is gone", await under(p));
  await fillForm(p, "Schedule expression", "0 9 * * *");

  // Every few hours, while a shop is open.
  await open(p);
  await fillForm(p, "Remind me to", "Look at the till");
  await choose(p, "How often", "Every few hours", "Every 2 hours");
  check(await chosen(p, "Between which times") === "All day", "every few hours goes on all day at first", await chosen(p, "Between which times"));
  await choose(p, "Between which times", "Between two times");
  await fillForm(p, "From", "08:30");
  await fillForm(p, "To", "18:00");
  for (const d of ["Sunday", "Saturday"]) await p.eval(`document.querySelector('${form} .when-days button[aria-label="${d}"]').click()`);
  const tops = await p.eval(`['From', 'To'].map((l) => Math.round(document.querySelector('${form} .when input[aria-label="' + l + '"]').getBoundingClientRect().top))`);
  check(tops[0] === tops[1], "from and to stand beside each other", tops);
  await picture(p, "between");
  await save(p);
  const till = (await jobs(c)).find((j) => j.name === "Look at the till");
  check(till?.schedule === "30 8-17/2 * * 1-5", "it is kept between the two times, on those days", till?.schedule);
  await open(p, till);
  check(await chosen(p, "How often") === "Every 2 hours" && await chosen(p, "Between which times") === "Between two times" && await written(p, "From") === "08:30" && await p.eval(`document.querySelectorAll('${form} .when-days [aria-pressed="true"]').length`) === 5, "opened again, the same choices stand there", [await chosen(p, "How often"), await written(p, "From")]);

  // With the largest letters what one writes is as large as what stands around it.
  await p.eval(`__mod('lib/prefs.ts').then((m) => { m.setPrefs('fontSize', 22); })`);
  await sleep(300);
  const sizes = await p.eval(`['.field-label', 'textarea', '.when input', '.pick'].map((s) => parseFloat(getComputedStyle(document.querySelector('${form} ' + s)).fontSize))`);
  check(sizes.slice(1).every((n) => n >= sizes[0]), "with the largest letters what one writes is as large as its label", sizes);
  check(await p.eval(`((b) => b.scrollWidth - b.clientWidth)(document.querySelector('${form} .form-body'))`) <= 1, "and the form still fits its width");
  await picture(p, "between-largest");
  // A date and its time stand beside each other where both can be read whole, else under each other.
  for (const [size, w] of [[14, 344], [22, 344], [22, 412]]) {
    await p.viewport(w, 882, true, 2);
    await p.eval(`__mod('lib/prefs.ts').then((m) => { m.setPrefs('fontSize', ${size}); })`);
    await choose(p, "How often", "Once");
    await sleep(200);
    const at = await p.eval(`['Date', 'Time'].map((l) => { const e = document.querySelector('${form} .when input[aria-label="' + l + '"]'), c = e.cloneNode(); c.style.cssText = 'position:absolute;flex:none;width:max-content'; e.parentNode.append(c); const r = e.getBoundingClientRect(), whole = r.width >= c.offsetWidth - 1 && r.right <= innerWidth; c.remove(); return [whole, Math.round(r.top)]; })`);
    check(at.every(([whole]) => whole) && (size > 14 || at[0][1] === at[1][1]), `a date and its time can be read whole (${w} wide, letters ${size})`, at);
    if (size > 14 && w === 344) await picture(p, "once-largest");
  }
  await p.eval(`__mod('lib/prefs.ts').then((m) => { m.setPrefs('fontSize', 14); })`);
  check(!p.errors.length, "times: no browser exceptions", p.errors);
  c.close();
  await p.close();
}

/** A task tells what it did. */
async function results(tag, w, h, touch, theme) {
  await mock("/__mock/reset");
  const c = await wsClient(`Results ${tag}`), p = await device();
  await p.viewport(w, h, touch, touch ? 2 : 1);
  await signIn(p, `Results ${tag}`);
  await p.theme(theme);
  const job = (over) => ({ id: "", name: "Stock list", schedule: "0 8 * * 1-5", prompt: "Say hello.", cwd: "/home/demo", enabled: true, permission: "default", ...over });
  const make = async (over) => (await c.rpc("save_job", { job: job(over) })).result;
  const stock = await make(), backup = await make({ name: "Backup", schedule: "0 7 * * 1" });
  await make({ name: "Winter feed", schedule: "0 7 * * 6", enabled: false });
  await list(p);
  await p.waitFor(row(stock.name));
  const plain = await line(p, stock.name);
  check(plain?.words === "Weekdays at 8:00 AM" && !plain.sign, `${tag}: before its first run a row says how often`, plain);

  // One that is paused says so, and can be read, once its words have faded in.
  await p.waitFor(`!${row("Winter feed")}.getAnimations({ subtree: true }).length`);
  const dim = await p.eval(`(() => {
    const r = ${row("Winter feed")}, rgb = (c) => (c.match(/[\\d.]+/g) ?? []).map(Number);
    const light = ([r, g, b]) => [r, g, b].map((v) => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((n, v, i) => n + v * [.2126, .7152, .0722][i], 0);
    let ground = r; while (!(rgb(getComputedStyle(ground).backgroundColor)[3] ?? 1)) ground = ground.parentElement;
    const back = rgb(getComputedStyle(ground).backgroundColor);
    return ['.srow-title', '.srow-meta', '.state-line'].map((s) => { const e = r.querySelector(s); let o = 1; for (let x = e; x; x = x.parentElement) o *= +getComputedStyle(x).opacity; const ink = rgb(getComputedStyle(e).color).slice(0, 3).map((v, i) => v * o + back[i] * (1 - o)), [a, b] = [light(ink), light(back)].sort((x, y) => y - x); return [e.textContent.trim(), Math.round((a + .05) / (b + .05) * 10) / 10]; });
  })()`);
  check(dim.every(([, by]) => by >= 4.5) && dim[1][0] === "Paused", `${tag}: a paused one says so and can be read`, dim);

  // While it runs, the row has the words of the run's own chat.
  const chat = (await c.rpc("run_job", { id: stock.id })).result;
  await c.rpc("abort", { session_id: chat.id });
  await p.waitFor(`!/ing now/.test(${row(stock.name)}?.innerText)`, 8000).catch(() => {});
  await c.rpc("mock_state", { session_id: chat.id, status: "running", says: { waits: "Claude Opus 5.6 is busy, trying again", until: Date.now() + 87_000 } });
  await p.waitFor(`${row(stock.name)}?.innerText.includes('is busy')`, 5000).catch(() => {});
  const busy = await line(p, stock.name);
  check(busy?.words.startsWith("Claude Opus 5.6 is busy, trying again") && busy.sign === "waiting", `${tag}: a run that is held up says by what, not "Running now"`, busy);
  await picture(p, `busy-${tag}`);
  await c.rpc("mock_state", { session_id: chat.id, status: "idle", says: null });

  // It ends with an answer nobody has opened: how it went in words, with the sign of a new answer.
  const ran = (await c.rpc("run_job", { id: stock.id })).result;
  await p.waitFor(`/finished/.test(${row(stock.name)}?.innerText)`, 30000).catch(() => {});
  const done = await line(p, stock.name);
  check(/^Weekdays · finished \d+:\d\d [AP]M$/.test(done?.words) && done.sign === "done" && done.news, `${tag}: the row says that it finished, and that an answer waits`, done);
  await p.waitFor(`__mod('lib/inboxState.ts').then((m) => m.inboxItems().some((n) => n.session_id === ${q(ran.id)}))`, 8000).catch(() => {});
  const bell = await p.eval(`__mod('lib/inboxState.ts').then((m) => ({ unread: m.inboxUnread(), rows: m.inboxItems().filter((n) => n.kind === 'job').map((n) => [n.who, n.says, n.seen, n.session_id]) }))`);
  check(bell.unread === 0 && bell.rows.length === 1 && bell.rows[0][3] === ran.id && bell.rows[0][1].startsWith("Finished: "), `${tag}: it leaves one quiet entry behind the bell, and no number on it`, bell);
  // The next run takes its place.
  const again = (await c.rpc("run_job", { id: stock.id })).result;
  await p.waitFor(`__mod('lib/inboxState.ts').then((m) => m.inboxItems().some((n) => n.session_id === ${q(again.id)}))`, 30000).catch(() => {});
  const after = await p.eval(`__mod('lib/inboxState.ts').then((m) => m.inboxItems().filter((n) => n.kind === 'job').map((n) => n.session_id))`);
  check(after.join() === again.id, `${tag}: the next run's stands in its place`, after);

  // One that failed has the sign a failed chat has.
  await c.rpc("run_job", { id: backup.id, fails: "The disk is full" });
  await p.waitFor(`/failed/.test(${row(backup.name)}?.innerText)`, 20000).catch(() => {});
  const failed = await line(p, backup.name);
  check(/^Every Monday · failed \d+:\d\d [AP]M$/.test(failed?.words) && failed.sign === "stopped", `${tag}: one that failed says so with its sign`, failed);
  await picture(p, `rows-${tag}`);

  // The new sign is there for an app that just started, too, and goes when the answer is opened.
  await p.goto(p.url ?? (await p.eval("location.href")), 1500);
  await p.waitFor(`document.querySelector('.workspace')`, 60000);
  await list(p);
  await p.waitFor(row(stock.name));
  await p.waitFor(`${row(stock.name)}.classList.contains('news')`, 5000).catch(() => {});
  check((await line(p, stock.name))?.sign === "done", `${tag}: an app that starts now shows it too`, await line(p, stock.name));
  await p.eval(`(${row(stock.name)}).querySelector('.srow-main').click()`);
  const here = `__mod('lib/workspace.ts').then(({ workspace: w }) => w.panes[w.focused()]?.content.sessionId)`;
  await p.waitFor(`${here}.then((id) => id === ${q(again.id)})`, 5000).catch(() => {});
  check(await p.eval(here) === again.id, `${tag}: a press opens the answer`, await p.eval(here));
  await sleep(600);
  await list(p);
  await p.waitFor(`!${row(stock.name)}?.classList.contains('news')`, 6000).catch(() => {});
  const seen = await line(p, stock.name);
  check(/ · finished /.test(seen?.words) && !seen.sign && !seen.news, `${tag}: once opened the words stay and the sign goes`, seen);
  check(!p.errors.length, `${tag}: no browser exceptions`, p.errors);
  c.close();
  await p.close();
}

/** "Remind me every day at 8": the card, the task, and where it is found again. */
async function asked() {
  await mock("/__mock/reset");
  const c = await wsClient("Asked"), p = await device();
  await p.viewport(412, 892, true, 2);
  await signIn(p, "Asked");
  const chat = (await c.rpc("create_session", { cwd: "/home/demo" })).result;
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${q(chat.id)}))`);
  const ask = async (text) => {
    await c.rpc("send", { session_id: chat.id, content: [{ type: "text", text }] });
    await p.waitFor(`document.querySelector('.need-card.approval')`, 15000);
    await sleep(500);
    return said(p, ".need-card.approval");
  };
  const card = await ask("Remind me every day at 8 to water the plants.");
  check(await said(p, ".need-card.approval .need-title") === "Every day at 8:00 AM · Water the plants", "the card reads like the reminder it becomes", card);
  check(!/notify|reason|unattended|message|anyone watching|agent/i.test(card), "nothing else is said on it", card);
  const buttons = await p.eval(`[...document.querySelectorAll('.need-card.approval .need-actions button')].map((b) => b.innerText.replace(/\\s+/g, ' ').trim())`);
  check(/^Set it up\b/.test(buttons[0]) && buttons.some((b) => /^Not now\b/.test(b)), "its button says what it does", buttons);
  await picture(p, "card");
  await p.clickText(".need-card.approval button", "Set it up");
  await p.waitFor(`document.querySelector('.schedule-card')`, 15000);
  const job = (await jobs(c)).find((j) => j.name === "Water the plants");
  check(job?.reminder === true && (await said(p, ".schedule-card")).includes("Every day at 8:00 AM"), "it is a reminder, and the chat shows it", [job, await said(p, ".schedule-card")]);
  // Work for an agent says in one line what it may do.
  await p.waitFor(`!document.querySelector('.need-card.approval')`, 5000);
  await sleep(1500);
  await ask("Look up tonight's frost every day at 8.");
  check(await said(p, ".need-card.approval .need-why") === "An AI does it each time, and may change files and run commands without asking you", "work for an AI says what it may do, in one line", await said(p, ".need-card.approval"));
  await picture(p, "card-ai");
  await p.clickText(".need-card.approval button", "Not now");
  // Among the upcoming reminders it stands with its own way in.
  await ui(p, `openSettings("notifications")`);
  await p.waitFor(`document.querySelector('.ux-alert-settings .disclosure')`, 8000);
  await p.clickText(".ux-alert-settings .disclosure", "More");
  await p.waitFor(`document.querySelector('#notification-reminders .notify-list')`, 8000).catch(() => {});
  const upcoming = await said(p, "#notification-reminders");
  check(upcoming.includes("Water the plants") && upcoming.includes("Every day at 8:00 AM"), "Upcoming reminders in Settings has it", upcoming);
  await p.eval(`document.querySelector('#notification-reminders').scrollIntoView({ block: 'center' })`);
  await picture(p, "settings");
  await p.clickText("#notification-reminders button", "Change");
  await p.waitFor(`document.querySelector('${form} .when')`, 5000).catch(() => {});
  check(await written(p, "Remind me to") === "Water the plants" && await p.eval(`((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + 40)); })(document.querySelector('${form}'))`), "Change opens it, in front", await written(p, "Remind me to"));
  // A reminder that becomes work for an AI, and back.
  await kind(p, "AI task");
  check((await formFields(p)).slice(0, 3).join() === "Name,What should it do?,When" && await written(p, "What should it do?") === "Water the plants", "as an AI task the words are what it should do", await formFields(p));
  await kind(p, "Reminder");
  check((await formFields(p)).slice(0, 2).join() === "Remind me to,When", "and back", await formFields(p));
  check(!p.errors.length, "asked: no browser exceptions", p.errors);
  c.close();
  await p.close();
}

/** On a server from before this, nothing is offered that it would refuse. */
async function older() {
  await mock("/__mock/reset?legacy_reminders=1");
  const p = await device();
  await p.viewport(1536, 864);
  await signIn(p, "Older server");
  await open(p);
  check((await kinds(p)).join() === "*AI task,Command" && (await formFields(p)).slice(0, 3).join() === "Name,What should it do?,When", "an older server: a new task is what it always was", [await kinds(p), await formFields(p)]);
  await openChoice(p, "How often");
  const often = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item .menu-label')].map((e) => e.textContent)`);
  check(!often.includes("Once") && often[0] === "Every day", "an older server: no single date", often);
  await p.clickText(".menu-pop .menu-item", "Every month");
  await p.waitFor(`document.querySelector('${form} .when-date')`);
  await p.eval(`document.querySelector('${form} .when-date').click()`);
  await p.waitFor(`document.querySelector('.when-dates-grid')`);
  check(!(await said(p, ".when-dates-grid")).includes("Last day"), "an older server: no last day");
  await p.close();
}

/** The way to one more stands on top of each list. */
async function more() {
  await mock("/__mock/reset");
  const p = await device();
  await p.viewport(1536, 864);
  await signIn(p, "One more");
  for (const [tab, name] of [["jobs", "New task"], ["bots", "New bot"], ["notes", "New note"]]) {
    await p.eval(`__mod('components/Sidebar.tsx').then((m) => m.revealSidebarTab(${q(tab)}))`);
    const button = `[...document.querySelectorAll('.sidebar button')].find((b) => b.getClientRects().length && b.getAttribute('aria-label') === ${q(name)} && b.closest('.sb-panel-head, .notes-head, .sb-none'))`;
    await p.waitFor(button, 5000).catch(() => {});
    const at = await p.eval(`((b) => { if (!b) return null; const r = b.getBoundingClientRect(), first = [...document.querySelectorAll('.sidebar .srow, .sidebar .note-row')].find((x) => x.getClientRects().length)?.getBoundingClientRect(); return { above: !first || r.bottom <= first.top + 1, text: b.innerText.trim() }; })(${button})`);
    check(at?.above && at.text === name, `${name} stands on top of its list`, at);
    if (tab === "jobs") await picture(p, "one-more");
  }
  await p.close();
}

run(async () => {
  for (const [tag, w, h, touch, theme] of [["344", 344, 882, true, "dark"], ["412", 412, 892, true, "light"], ["laptop", 1536, 864, false, "dark"]]) await first(tag, w, h, touch, theme);
  await times();
  for (const [tag, w, h, touch, theme] of [["344", 344, 882, true, "light"], ["laptop", 1536, 864, false, "dark"]]) await results(tag, w, h, touch, theme);
  await asked();
  await older();
  await more();
  finish();
});
