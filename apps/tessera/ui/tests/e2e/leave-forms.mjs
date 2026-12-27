// A form with something unsaved in it never goes without asking, whichever way out and however often: Back, the X,
// Escape, a press beside it, Cancel, and closing the settings around a half-written login. And a second press where
// a form, a question or a menu just was presses nothing behind it. What was deleted on another device meanwhile doesn't
// come back by Save.
import { SHOTS, check, device, finish, fillForm, choose, openMore, mock, run, signIn, sleep, wsClient, written } from "./cdp.mjs";

const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then((m) => { m.${js}; })`);
const back = async (p) => { await p.eval(`history.back()`); await sleep(450); };
const asks = (p) => p.eval(`[...document.querySelectorAll('.modal h2')].some((h) => h.textContent === 'Discard changes?')`);
const spot = (p, sel, words = "") => p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.textContent.includes(${JSON.stringify(words)}) && e.getClientRects().length).at(-1); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
const press = async (p, sel, words) => {
  const at = await spot(p, sel, words);
  if (!at) throw new Error(`nothing to press: ${sel} ${words ?? ""}`);
  await (p.touch ? p.tap(...at) : p.mouse(...at));
  await sleep(600);
};
const gone = async (p, sel) => { await sleep(300); return !(await p.eval(`!!document.querySelector('${sel}')`)); };

/** Every way out, twice where it can be: it asks, "Keep editing" keeps all of it, and it asks again. */
async function everyWay(p, tag, { form, title, kept, ways }) {
  const whole = async () => !(await gone(p, form)) && await kept();
  for (const [name, leave] of ways) {
    await leave();
    const first = await asks(p);
    if (first) await press(p, ".dialog-actions button", "Keep editing");
    const held = first && !(await asks(p)) && await whole();
    await leave();
    const second = held && await asks(p);
    // (Back over the question is "Keep editing" too.)
    if (second) await back(p);
    check(first && held && second && !(await asks(p)) && await whole(), `${tag}: ${title}: ${name} asks, and asks again, and nothing written is lost`, { first, held, second, whole: await whole() });
    if (await gone(p, form)) return false;
  }
  await ways[0][1]();
  const look = await p.eval(`[...document.querySelectorAll('.dialog-actions button')].map((b) => [b.textContent.trim(), [...b.classList].filter((c) => /^btn-/.test(c)).join(), b === document.activeElement].join(' '))`);
  check(look.join() === "Keep editing btn-primary true,Discard changes btn-danger false", `${tag}: ${title}: the filled button is the one that loses nothing`, look);
  await p.shot(`${SHOTS}/leave-${tag.replace(/\W+/g, "-")}-${title.replace(/\W+/g, "-")}.png`);
  await press(p, ".dialog-actions button", "Discard changes");
  check(await gone(p, form), `${tag}: ${title}: Discard changes leaves`);
  return true;
}

run(async () => {
  for (const [w, h, touch, theme] of [[344, 882, true, "dark"], [1440, 900, false, "light"]]) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const other = await wsClient(`Laptop ${w}`);
    const p = await device();
    p.touch = touch;
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await signIn(p, `Forms ${w}`);
    await p.theme(theme);
    await p.waitFor(`performance.getEntriesByType('resource').some((e) => /lib\\/trail/.test(e.name))`, 15000);
    await sleep(500);
    const tag = `${w} ${theme}`;
    const esc = () => p.key("Escape", "Escape", 0, 27).then(() => sleep(450));
    const x = (form) => () => press(p, `${form} .modal-close`);
    const beside = async () => { const at = await p.eval(`(() => { const r = [...document.querySelectorAll('.modal')].at(-1).getBoundingClientRect(); return r.left > 20 ? [r.left - 10, r.top + 40] : null; })()`); if (at) await p.mouse(...at); await sleep(450); return !!at; };
    const common = (form, cancel) => [["Back", () => back(p)], ["the X", x(form)], ["Escape", esc], ["Cancel", () => press(p, `${form} ${cancel}`, "Cancel")], ...(touch ? [] : [["a press beside it", beside]])];

    // ── a scheduled task: written, one choice from a menu of the form, and more opened ──
    let form = ".job-editor-view";
    await ui(p, "openJobEditor(null)");
    await p.waitFor(`document.querySelector('${form} .job-editor-form')`, 15000);
    await sleep(500);
    await press(p, `${form} textarea[aria-label="Remind me to"]`);
    await fillForm(p, "Remind me to", "Check the oven");
    await choose(p, "How often", "Weekdays");
    await openMore(p);
    await everyWay(p, tag, { form, title: "a task", kept: async () => await written(p, "Remind me to") === "Check the oven", ways: common(form, ".form-foot button") });

    // ── a bot, and a task inside its form ──
    form = ".bot-editor";
    await ui(p, "openBotEditor(null)");
    await p.waitFor(`document.querySelector('#be-name')`, 15000);
    await sleep(500);
    await press(p, "#be-name");
    await fillForm(p, "Name", "Fern");
    await everyWay(p, tag, { form, title: "a bot", kept: async () => await p.eval(`document.querySelector('#be-name').value`) === "Fern", ways: common(form, ".be-actions button") });

    // ── a channel ──
    form = ".channel-editor";
    await ui(p, "openChannelEditor([])");
    await p.waitFor(`document.querySelector('${form} input')`, 15000);
    await sleep(500);
    const name = `${form} input[aria-label="Channel name"]`;
    await press(p, name);
    await p.type("garden-plan");
    await everyWay(p, tag, { form, title: "a channel", kept: () => p.eval(`document.querySelector('${name}').value === 'garden-plan'`), ways: [...common(form, ".form-actions button"), ["New bot", () => press(p, `${form} .member-new`)]] });

    // ── a login in the settings: closing the settings around it asks as well ──
    form = ".secret-editor";
    await ui(p, `openSettings('secrets')`);
    await p.waitFor(`document.querySelector('.cred-add:not(:disabled)')`, 15000);
    await sleep(500);
    await press(p, ".cred-add");
    await press(p, ".menu-item", "Login");
    await p.waitFor(`document.querySelector('${form} input')`, 5000);
    await p.eval(`document.querySelector('${form} input').focus()`);
    await p.type("Seed shop");
    // (A page of a section: one step leads up to that, the next one out.)
    const out = (step) => async () => { await step(); if (!(await asks(p))) await step(); };
    const kept = () => p.eval(`!!document.querySelector('${form} input').getClientRects().length && document.querySelector('${form} input').value === 'Seed shop'`);
    await everyWay(p, tag, { form, title: "a login", kept, ways: [...(touch ? [] : [["the settings’ X", () => press(p, `.settings [aria-label="Close settings"]`)]]), ["Back", out(() => back(p))], ["Escape", out(esc)], ["Cancel", () => press(p, `${form} button`, "Cancel")]] });
    await ui(p, "setSettingsTab(null)");
    await sleep(300);

    // ── nothing written: nothing is asked ──
    await ui(p, "openJobEditor(null)");
    await p.waitFor(`document.querySelector('.job-editor-form')`, 5000);
    await sleep(400);
    await back(p);
    check(await gone(p, ".job-editor-view") && !(await asks(p)), `${tag}: an empty form goes at once`);
    await ui(p, "openJobEditor(null)");
    await p.waitFor(`document.querySelector('.job-editor-form')`, 5000);
    await sleep(400);
    for (const kind of ["Command", "AI task"]) await press(p, ".form-kind button", kind);
    await back(p);
    check(await gone(p, ".job-editor-view") && !(await asks(p)), `${tag}: so does one where only the kind was chosen`);

    // ── the same form on two devices: what only the other one changed stays ──
    {
      const jobs = async () => (await other.rpc("list_jobs")).result, bots = async () => (await other.rpc("list_bots")).result;
      const job = (await jobs()).find((j) => j.enabled && !j.check && !j.bot_id), bot = (await bots())[0];
      await p.eval(`__mod('lib/store.ts').then((s) => __mod('lib/ui.ts').then((m) => { m.openJobEditor(s.state.jobs.find((j) => j.id === ${JSON.stringify(job.id)})); }))`);
      await p.waitFor(`document.querySelector('.job-editor-form')`, 5000);
      await sleep(400);
      await other.rpc("save_job", { job: { ...job, name: "Renamed elsewhere", enabled: false } });
      await fillForm(p, "What should it do?", "Written here");
      await press(p, ".job-editor-view .form-foot button", "Save");
      await sleep(400);
      const both = (await jobs()).find((j) => j.id === job.id);
      check(both.name === "Renamed elsewhere" && both.enabled === false && both.prompt === "Written here", `${tag}: a task changed on two devices keeps both changes`, { name: both.name, enabled: both.enabled, prompt: both.prompt });
      await ui(p, `setBotEditor({ id: ${JSON.stringify(bot.id)} })`);
      await p.waitFor(`document.querySelector('.bot-editor #be-name')`, 8000);
      await sleep(400);
      await other.rpc("save_bot", { bot: { ...bot, role: "Changed elsewhere" } });
      await fillForm(p, "Name", "Written here");
      await press(p, ".be-actions .btn-primary", "Save");
      await sleep(600);
      const saved = (await bots()).find((b) => b.id === bot.id);
      check(saved.role === "Changed elsewhere" && saved.name === "Written here", `${tag}: and so does a bot`, { name: saved.name, role: saved.role });
      await ui(p, "setBotEditor(null)");
      await sleep(400);
    }

    // ── a task deleted on the other device while its form is open here: it says so, and is made again only by a press that says that ──
    for (const behind of [false, true]) {
      const name = behind ? "Stock list" : "Price labels", how = behind ? "deleted while this device was away" : "deleted on another device";
      const named = async () => (await other.rpc("list_jobs")).result.filter((j) => j.name === name);
      let job = (await other.rpc("save_job", { job: { id: "", name, schedule: "0 9 * * *", prompt: "Which labels are missing?", cwd: "/home/user/projects", enabled: true, permission: "ask" } })).result;
      await other.rpc("run_job", { id: job.id });
      job = (await named())[0];
      const listed = `__mod('lib/store.ts').then((s) => s.state.jobs.some((j) => j.id === ${JSON.stringify(job.id)} && j.last_session))`;
      await p.waitFor(listed, 5000);
      await p.eval(`__mod('lib/store.ts').then((s) => __mod('lib/ui.ts').then((m) => { m.openJobEditor(s.state.jobs.find((j) => j.id === ${JSON.stringify(job.id)})); }))`);
      await p.waitFor(`document.querySelector('.job-editor-form')`, 5000);
      await fillForm(p, "What should it do?", "Which labels are missing, by shelf?");
      await other.rpc("delete_job", { id: job.id });
      await p.waitFor(`${listed}.then((there) => !there)`, 5000);
      if (behind) {
        await p.eval(`__mod('lib/store.ts').then((s) => { s.setState('jobs', (l) => [...l, ${JSON.stringify(job)}]); })`);
        await press(p, ".job-editor-view .form-foot button", "Save");
      }
      await p.waitFor(`/This task was deleted/.test(document.querySelector('.job-editor-view .form-foot')?.innerText)`, 5000).catch(() => {});
      await sleep(300);
      const foot = await p.eval(`(document.querySelector('.job-editor-view .form-foot')?.innerText ?? '').split(/\\n+/).map((x) => x.trim()).filter(Boolean).join(' | ')`);
      check(foot === "This task was deleted. | Cancel | Save as a new task" && !(await named()).length, `${tag}: a task ${how} says so once, and stays deleted`, [foot, await named()]);
      check(await written(p, "What should it do?") === "Which labels are missing, by shelf?", `${tag}: and what was written in its form is still there`);
      for (const look of ["dark", "light"]) { await p.theme(look); await sleep(200); await p.shot(`${SHOTS}/deleted-task-${w}-${look}${behind ? "-behind" : ""}.png`); }
      await p.theme(theme);
      if (behind) {
        await press(p, ".job-editor-view .form-foot button", "Cancel");
        await press(p, ".dialog-actions button", "Discard changes");
        check(await gone(p, ".job-editor-view") && !(await named()).length, `${tag}: Cancel leaves it deleted`);
      } else {
        await press(p, ".job-editor-view .form-foot button", "Save as a new task");
        const now = await named();
        check(await gone(p, ".job-editor-view") && now.length === 1 && now[0].id !== job.id && now[0].prompt === "Which labels are missing, by shelf?" && !now[0].last_run, `${tag}: "Save as a new task" makes one, which hasn't run yet`, now);
      }
      await ui(p, "setJobEditor(null)");
      await sleep(300);
    }

    // ── pressed twice ──
    const twice = async (at, pause = 120) => { const hit = () => (touch ? p.tap(...at) : p.mouse(...at)); await hit(); await sleep(pause); await hit(); };
    await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('ses_8c1f2a9d4e70', { pane: m.workspace.focused() }))`);
    await sleep(800);
    const watch = () => p.eval(`(() => { window.__hit = []; window.__stop?.(); const on = (e) => { if (!e.target.closest?.('.modal-backdrop, .menu-pop, .popover')) window.__hit.push(e.type + ' ' + (e.target.className?.baseVal ?? e.target.className ?? e.target.nodeName)); }; for (const t of ['pointerdown', 'mousedown', 'click']) document.addEventListener(t, on, true); window.__stop = () => { for (const t of ['pointerdown', 'mousedown', 'click']) document.removeEventListener(t, on, true); }; })()`);
    await ui(p, "openJobEditor(null)");
    await p.waitFor(`document.querySelector('.job-editor-form')`, 5000);
    await sleep(400);
    await fillForm(p, "Remind me to", "Say so once.");
    await watch();
    await twice(await spot(p, ".job-editor-view .form-foot button", "Save"), 250);
    await sleep(600);
    check(await gone(p, ".job-editor-view") && !(await p.eval(`window.__hit.length`)), `${tag}: Save pressed twice saves, and nothing behind the form is pressed`, await p.eval(`window.__hit`));
    await p.eval(`__mod('lib/ui.ts').then((m) => { window.__said = 0; m.confirmDialog({ title: 'Delete it?', confirmLabel: 'Delete', danger: true }).then((yes) => (window.__said += yes ? 1 : 10)); })`);
    await p.waitFor(`document.querySelector('.dialog-actions')`, 3000);
    await sleep(300);
    await watch();
    await twice(await spot(p, ".dialog-actions .btn-danger"));
    await sleep(300);
    check(await p.eval(`window.__said === 1 && !window.__hit.length`), `${tag}: Delete pressed twice is one Delete`, await p.eval(`[window.__said, ...window.__hit]`));
    if (!touch) {
      await ui(p, "openJobEditor(null)");
      await p.waitFor(`document.querySelector('.job-editor-form')`, 5000);
      await sleep(400);
      await watch();
      await beside();
      check(await gone(p, ".job-editor-view") && !(await p.eval(`window.__hit.length`)), `${tag}: a press beside a form closes it and presses nothing under it`, await p.eval(`window.__hit`));
    }
    await sleep(600);
    await watch();
    const at = await spot(p, ".pane.focused .composer textarea");
    await (touch ? p.tap(...at) : p.mouse(...at));
    await sleep(200);
    check(await p.eval(`window.__hit.length > 0 && document.activeElement?.matches('.composer textarea')`), `${tag}: a moment later the same place answers again`);
    console.log("errors", p.errors);
    other.close();
    await p.close();
  }
  finish();
});
