import { SHOTS, check, choose, chooseModel, chosen, device, fillForm, finish, menuLabels, menuPick, mock, openMore, run, signIn, sleep, written, wsClient } from "./cdp.mjs";
run(async () => {
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Bot editor");
  for (const theme of ["dark", "light"]) {
    await p.theme(theme);
    for (const [w, h, m] of [[673, 841, 1], [717, 512, 1], [841, 701, 1], [884, 1104, 1], [768, 1024, 1], [1440, 900, 0], [375, 812, 1], [360, 780, 1]]) {
      await p.viewport(w, h, !!m, m ? 2 : 1);
      await sleep(250);
      await p.eval(`__mod('lib/ui.ts').then(m => m.openBotEditor('bot_nova01'))`);
      // The editor's form is a part loaded on first use: wait for it, then let its layout settle.
      await p.waitFor(`document.querySelector('.be-form')`, 20000);
      await sleep(1300);
      const g = await p.eval(`(() => {
        const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), b: Math.round(b.bottom) }; };
        return { modal: r('.bot-editor'), form: r('.be-form'), actions: r('.be-actions'), primary: r('.be-actions .btn-primary'), name: r('#be-name'), avatar: r('[data-bot-section=appearance]'), fields: r('.be-id-fields'), gallery: !!document.querySelector('.be-avatar'), privacy: r('#bot-chat-access'), vh: innerHeight, vw: innerWidth, overflowX: document.querySelector('.be-form').scrollWidth > document.querySelector('.be-form').clientWidth + 1 };
      })()`);
      if (theme === "dark") {
        check(g.actions && g.primary && g.primary.b <= g.vh && g.primary.y >= 0, `${w}x${h}: actions visible and pinned`, g.primary);
        check(!g.overflowX, `${w}x${h}: no sideways scroll in the form`);
        check(g.modal.w <= 1080 && (w < 701 || g.modal.x >= 12), `${w}x${h}: a centred sheet with margins (w ${g.modal.w}, x ${g.modal.x})`);
        if (w >= 701) check(g.name.w <= 520, `${w}x${h}: name input not stretched (${g.name.w}px)`);
        if (w >= 768 && h > 600) check(g.avatar && g.fields && g.privacy && !g.gallery && g.avatar.y > g.privacy.y && g.privacy.y > g.fields.y, `${w}x${h}: existing avatar summary comes after identity and access, without a gallery`, g);
      }
      await p.shot(`${SHOTS}/boteditor-${w}x${h}-${theme}.png`);
      if (theme === "dark" && (w === 717 || w === 884)) {
        await p.eval(`document.querySelector('.be-form').scrollTop = 99999`);
        await sleep(200);
        await p.shot(`${SHOTS}/boteditor-${w}x${h}-${theme}-scrolled.png`);
      }
      await p.eval(`__mod('lib/ui.ts').then(m => m.setBotEditor(null))`);
      await sleep(250);
    }
  }
  // a new bot too
  await p.theme("dark");
  await p.viewport(841, 701, true, 2);
  await p.eval(`__mod('lib/ui.ts').then(m => m.openBotEditor(null))`);
  await sleep(900);
  // A new bot asks what it is called and what it is for. One press deeper is the rest, with tasks and their controls folded.
  const tasks = '[data-bot-section="tasks"] > button';
  const asks = await p.eval(`(() => { const f = document.querySelector('.be-form'), shown = (e) => e.getClientRects().length > 0; return { fields: [...f.querySelectorAll('.field-label')].filter(shown).map((e) => e.textContent), typed: [...f.querySelectorAll('input, textarea')].filter(shown).length, folds: [...f.querySelectorAll('.bot-fold, [role=radiogroup], .toggle')].filter(shown).length, more: f.querySelector('.form-more-line')?.innerText.replace(/\\s+/g, ' ').trim() }; })()`);
  check(asks.fields.join() === "Name,What is this bot for?" && asks.typed === 2 && !asks.folds && asks.more === "More Reads only its own chats", "a new bot asks for its name and what it is for, and says in the line below what it may read", asks);
  await p.shot(`${SHOTS}/boteditor-new-short-841x701-dark.png`);
  await openMore(p);
  const first = await p.eval(`(() => ({ tpl: !!document.querySelector('.be-templates'), name: !!document.querySelector('#be-name'), access: !!document.querySelector('#bot-chat-access'), duties: !!document.querySelector('.bot-tasks'), personality: !!document.querySelector('[aria-label="How to answer"]') }))()`);
  check(first.tpl && first.name && first.access && !first.duties && !first.personality, "new bot: one press deeper its access is visible, tasks and instructions folded", first);
  await p.shot(`${SHOTS}/boteditor-new-841x701-dark.png`);
  await p.click(tasks);
  await p.waitFor(`document.querySelector('.bot-tasks')`);
  check(await p.eval(`document.querySelector(${JSON.stringify(tasks)}).getAttribute('aria-expanded') === 'true' && !document.querySelector('[aria-label="How to answer"]')`), "only Scheduled tasks opens in place");
  await p.shot(`${SHOTS}/boteditor-new-tasks-841x701-dark.png`);
  // Duties while creating a bot: drafted in the form, created with the bot, nothing before.
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 375, 812, true]]) {
    for (const theme of ["dark", "light"]) {
      await mock("/__mock/reset");
      const q = await device();
      await q.viewport(w, h, mobile, mobile ? 2 : 1);
      await signIn(q, `Bot duties ${label}`);
      await q.theme(theme);
      const c = await wsClient("duties");
      const jobs = async () => (await c.rpc("list_jobs")).result;
      const bots = async () => (await c.rpc("list_bots")).result;
      const botNamed = async (name) => (await bots()).find((x) => x.name === name);
      const jobsOf = async (name) => {
        const bot = await botNamed(name);
        return bot ? (await jobs()).filter((j) => j.bot_id === bot.id) : [];
      };
      const sec = ".bot-editor .bot-tasks";
      const rows = () => q.eval(`[...document.querySelectorAll('${sec} .bot-task-name')].map((e) => e.textContent)`);
      const text = (sel) => q.eval(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? null`);
      const fill = (sel, v) =>
        q.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(v)}); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      const openNew = async (tpl) => {
        await q.eval(tpl ? `__mod('components/BotEditor.tsx').then((m) => m.openBotTemplate('${tpl}'))` : `__mod('lib/ui.ts').then((m) => m.openBotEditor(null))`);
        await openMore(q);
        await q.waitFor(`document.querySelector(${JSON.stringify(tasks)})`);
        await q.eval(`document.querySelector(${JSON.stringify(tasks)}).click()`);
        await q.waitFor(`document.querySelector('${sec}')`);
        await sleep(500);
      };
      // A task takes the form's place while it is edited: the same form as in the Scheduled tab.
      const task = ".bot-editor .job-editor-form";
      const submit = () => q.click(`${task} button[type=submit]`);
      const back = (name) => q.waitFor(`!document.querySelector('${task}') && document.querySelector('${sec}')?.getClientRects().length${name ? ` && document.querySelector('${sec}').innerText.includes(${JSON.stringify(name)})` : ""}`);
      const openTask = async () => {
        await q.click(`${sec} .bot-task-add`);
        await q.waitFor(`document.querySelector('${task}')`);
      };
      // The rest of a row is in its menu, the sidebar's.
      const taskMenu = async (name) => {
        await q.click(`${sec} button[aria-label="Options for ${name}"]`);
        await q.waitFor(`document.querySelector('.menu-pop .menu-item')`);
        await sleep(250);
        return menuLabels(q);
      };
      const closeMenu = async () => {
        await q.key("Escape", "Escape", 0, 27);
        await q.waitFor(`!document.querySelector('.menu-pop')`);
      };
      // When it runs is said in words; the codes these cases type are under Custom.
      const addDuty = async (name, schedule, prompt) => {
        await openTask();
        await fillForm(q, "Name", name);
        await choose(q, "How often", "Custom");
        await fillForm(q, "Schedule expression", schedule);
        await fillForm(q, "What should it do?", prompt);
        await submit();
        await back(name);
      };
      const showDuties = () => q.eval(`document.querySelector('${sec}').scrollIntoView({ block: 'start' })`);
      const tag = `${label} ${theme}`;
      const base = (await jobs()).length;
      const nBots = (await bots()).length;

      // before the bot exists
      await openNew();
      const intro = await text(sec);
      check(!/first/i.test(intro ?? "") && (await text(`${sec} .bot-task-add`))?.trim() === "Add task", `${tag}: Scheduled tasks offers "Add task" for a new bot, no "save first"`, intro);
      await fill("#be-name", "Orion");
      await addDuty("Morning briefing", "0 8 * * 1-5", "Brief me on today.");
      await addDuty("Nightly digest", "0 22 * * *", "Summarise the day.");
      check(JSON.stringify(await rows()) === JSON.stringify(["Morning briefing", "Nightly digest"]), `${tag}: both duties are listed as drafts`, await rows());
      check((await text(`${sec} .be-note`))?.includes("Added when you create Orion"), `${tag}: the list says when they are added`);
      const drafted = await taskMenu("Nightly digest");
      check(drafted.includes("Remove") && !drafted.some((l) => /Run|Delete/.test(l)), `${tag}: nothing to run on a draft`, drafted);
      await closeMenu();
      check((await text("#bot-tasks"))?.includes("2 tasks"), `${tag}: the line over them counts the drafts`, await text("#bot-tasks"));
      check((await jobs()).length === base && !(await botNamed("Orion")), `${tag}: nothing is created before saving`);
      // remove one, edit the other
      await taskMenu("Nightly digest");
      await menuPick(q, "Remove");
      await sleep(250);
      check(JSON.stringify(await rows()) === JSON.stringify(["Morning briefing"]) && (await q.eval(`__mod('lib/ui.ts').then((m) => !m.dialog())`)), `${tag}: a draft is removed straight away, no confirm`, await rows());
      await q.click(`${sec} button[aria-label="Edit Morning briefing"]`);
      await q.waitFor(`document.querySelector('${task}')`);
      check((await text(".bot-editor h2")) === "Edit task for Orion" && (await text(`${task} button[type=submit]`))?.trim() === "Update task", `${tag}: editing a draft says so`, await text(".bot-editor h2"));
      check(await chosen(q, "How often") === "Weekdays" && await written(q, "Time") === "08:00", `${tag}: and says in words when it runs`);
      await fillForm(q, "Name", "Weekday briefing");
      await submit();
      await back("Weekday briefing");
      check(JSON.stringify(await rows()) === JSON.stringify(["Weekday briefing"]), `${tag}: the edit is kept`, await rows());
      // a bad schedule is caught in the draft editor
      await openTask();
      await fillForm(q, "Name", "Bad one");
      await choose(q, "How often", "Custom");
      await fillForm(q, "Schedule expression", "nonsense");
      await fillForm(q, "What should it do?", "x");
      await submit();
      await sleep(250);
      const refused = await q.eval(`(() => { const f = document.querySelector('${task} [data-field="when"]'); const r = f.getBoundingClientRect(), b = document.querySelector('${task} .form-body').getBoundingClientRect(); return { says: f.querySelector('.field-wrong')?.textContent ?? '', seen: r.top >= b.top - 1 && r.bottom <= b.bottom + 1, focus: f.contains(document.activeElement) }; })()`);
      check(/isn’t a time I understand/.test(refused.says) && refused.seen && refused.focus, `${tag}: an invalid schedule is refused before the bot is saved, at its field`, refused);
      // an open, half-filled duty isn't silently dropped: nothing creates the bot from here, and leaving asks
      check(await q.eval(`!document.querySelector('.be-actions')?.getClientRects().length`) && !(await botNamed("Orion")), `${tag}: no Create beside an open task form`);
      await q.clickText(`${task} .form-foot button`, "Cancel");
      await q.waitFor(`document.querySelector('.dialog-actions button[type=submit]')?.textContent.includes('Discard changes')`);
      check(!!(await q.eval(`!!document.querySelector('${task}')`)), `${tag}: leaving a half-filled task asks first`);
      await q.eval(`document.querySelector('.dialog-actions button[type=submit]').click()`);
      await back();
      check(JSON.stringify(await rows()) === JSON.stringify(["Weekday briefing"]) && (await text(".be .form-error")) === null && await written(q, "Name") === "Orion", `${tag}: cancelling the editor adds nothing, and the form is as it was`, await rows());
      const head = await q.eval(`(() => { const h = document.querySelector('${sec} .bot-task'); const r = h.getBoundingClientRect(); const a = h.querySelector('.bot-task-more').getBoundingClientRect(); return { h: Math.round(r.height), aTop: Math.round(a.top - r.top), over: document.querySelector('.be-form').scrollWidth > document.querySelector('.be-form').clientWidth + 1 }; })()`);
      check(head.h <= 70 && head.aTop < 40 && !head.over, `${tag}: a draft row is one compact line, no sideways scroll`, head);
      await showDuties();
      await sleep(250);
      await q.shot(`${SHOTS}/bot-duties-draft-${label}-${theme}.png`);

      // create: the duty arrives with the bot, once
      await q.clickText(".be-actions .btn", "Create and edit");
      await q.waitFor(`document.body.innerText.includes('Orion created with 1 task')`, 6000);
      const cer = await jobsOf("Orion");
      check(cer.length === 1 && cer[0].name === "Weekday briefing" && cer[0].schedule === "0 8 * * 1-5", `${tag}: the new bot has exactly the drafted duty`, cer);
      check((await jobs()).length === base + 1, `${tag}: and nothing else was created (the removed draft isn't)`, (await jobs()).length);
      await sleep(300);
      const real = await taskMenu("Weekday briefing");
      check(JSON.stringify(await rows()) === JSON.stringify(["Weekday briefing"]) && real.includes("Run now") && real.includes("Delete…"), `${tag}: afterwards it is a real duty (it can be run)`, real);
      await closeMenu();
      await showDuties();
      await q.shot(`${SHOTS}/bot-duties-created-${label}-${theme}.png`);

      // closing without saving creates nothing
      await q.clickText(".be-actions .btn", "Cancel");
      await q.waitFor(`!document.querySelector('.bot-editor')`);
      await openNew();
      await fill("#be-name", "Ghost");
      await addDuty("Never created", "0 7 * * *", "Nope.");
      await q.clickText(".be-actions .btn", "Cancel");
      await q.waitFor(`document.querySelector('.dialog-actions button[type=submit]')?.textContent.includes('Discard changes')`);
      await q.eval(`document.querySelector('.dialog-actions button[type=submit]').click()`);
      await q.waitFor(`!document.querySelector('.bot-editor')`);
      check((await jobs()).length === base + 1 && !(await botNamed("Ghost")), `${tag}: closing the form without saving creates no bot and no duty`);

      // a template's duty arrives once, follows the bot's home folder, and can be dropped
      await openNew("assistant");
      check(await q.eval(`!document.querySelector('.tpl-duty input').checked`), `${tag}: the template task is offered unchecked`);
      check((await rows()).length === 0, `${tag}: no draft without opt-in`, await rows());
      await q.click(".tpl-duty input");
      await q.waitFor(`document.querySelector('.bot-tasks .bot-task')`);
      await q.click(".tpl-duty input");
      await sleep(200);
      check((await rows()).length === 0, `${tag}: unticking drops it`, await rows());
      await q.click(".tpl-duty input");
      await sleep(200);
      check(JSON.stringify(await rows()) === JSON.stringify(["Morning briefing"]), `${tag}: ticking brings it back`, await rows());
      await q.click('[data-bot-section="working"] > button');
      await fill('#bot-starting-folder', "/srv/assistant-home");
      await sleep(250);
      await q.click(`${sec} button[aria-label="Edit Morning briefing"]`);
      await q.waitFor(`document.querySelector('${task} .form-more-sum')?.textContent`);
      check(((await text(`${task} .form-more-sum`)) ?? "").includes("assistant-home"), `${tag}: the template's duty has the bot's home folder`, await text(`${task} .form-more-sum`));
      await q.clickText(`${task} .form-foot button`, "Cancel");
      await back();
      await showDuties();
      await q.shot(`${SHOTS}/bot-duties-template-${label}-${theme}.png`);
      await q.clickText(".be-actions .btn", "Create and edit");
      await q.waitFor(`document.body.innerText.includes('created with 1 task')`, 6000);
      const nova2 = (await bots()).filter((x) => x.name === "Nova" && x.id !== "bot_nova01").pop();
      const nj = nova2 ? (await jobs()).filter((j) => j.bot_id === nova2.id) : [];
      check(nj.length === 1 && nj[0].name === "Morning briefing" && nj[0].cwd === "/srv/assistant-home" && !nj[0].reminder, `${tag}: the template's duty was created once, as work for the bot, in its home`, nj);
      await q.clickText(".be-actions .btn", "Cancel");
      await sleep(300);
      await openNew("assistant");
      await fill("#be-name", "Plain Nova");
      await q.clickText(".be-actions .btn", "Create and edit");
      await q.waitFor(`document.body.innerText.includes('Plain Nova created')`, 6000);
      check((await jobsOf("Plain Nova")).length === 0, `${tag}: a template task left unchecked is not created`);
      await q.clickText(".be-actions .btn", "Cancel");
      await sleep(300);

      // one duty the server refuses: the bot and the other duty are created, the failed one stays to fix
      await openNew();
      await fill("#be-name", "Scylla");
      await addDuty("Good duty", "0 9 * * *", "Fine.");
      await addDuty("Broken duty", "0 9 31 2 *", "Rejected by the server."); // a day that never comes
      await q.clickText(".be-actions .btn", "Create and edit");
      await q.waitFor(`document.querySelector('${sec} .bot-task-error')`, 6000);
      await sleep(500);
      const scy = await jobsOf("Scylla");
      check(scy.length === 1 && scy[0].name === "Good duty", `${tag}: the other duty is created`, scy);
      check(JSON.stringify(await rows()) === JSON.stringify(["Broken duty", "Good duty"]), `${tag}: the failed duty stays in the list, above the real one`, await rows());
      check(/Invalid schedule/.test((await text(`${sec} .bot-task-error`)) ?? "") && /saved, but a task couldn't be added/.test((await text(".be .form-foot .form-error")) ?? ""), `${tag}: the reason is shown on the task and in the form`, [await text(`${sec} .bot-task-error`), await text(".be .form-foot .form-error")]);
      check(await q.eval(`!!document.querySelector('.bot-editor')`), `${tag}: the form stays open`);
      await showDuties();
      await sleep(250);
      await q.shot(`${SHOTS}/bot-duties-failed-${label}-${theme}.png`);
      await q.click(`${sec} button[aria-label="Edit Broken duty"]`);
      await q.waitFor(`document.querySelector('${task}')`);
      check(/Invalid schedule/.test((await text(`${task} .form-error`)) ?? ""), `${tag}: editing it shows the reason again`);
      check(await written(q, "Schedule expression") === "0 9 31 2 *", `${tag}: with the code that was refused`);
      await fillForm(q, "Schedule expression", "@every 90m");
      check((await text(`${task} button[type=submit]`))?.trim() === "Save", `${tag}: saving it says "Save" now that the bot exists`);
      await submit();
      await sleep(600);
      const scy2 = await jobsOf("Scylla");
      check(scy2.length === 2 && scy2.some((j) => j.name === "Broken duty" && j.schedule === "@every 90m"), `${tag}: the fixed duty is created`, scy2);
      check(JSON.stringify(await rows()) === JSON.stringify(["Good duty", "Broken duty"]) && (await q.eval(`!document.querySelector('${sec} .bot-task-error')`)), `${tag}: and the list is all real duties`, await rows());
      await q.clickText(".be-actions .btn", "Cancel");
      await sleep(300);

      // Create and chat also creates them, then closes the form
      await openNew();
      await fill("#be-name", "Hydra");
      await addDuty("Head count", "0 12 * * *", "Count heads.");
      await q.clickText(".be-actions .btn", "Create and chat");
      await q.waitFor(`!document.querySelector('.bot-editor')`, 6000);
      const hyd = await jobsOf("Hydra");
      check(hyd.length === 1 && hyd[0].name === "Head count", `${tag}: "Create and chat" creates the duty and closes the form`, hyd);
      check((await bots()).length === nBots + 5, `${tag}: one bot per Create (${nBots + 5})`, (await bots()).length);
      console.log(tag, "errors", q.errors);
      c.close();
      await q.close();
    }
  }
  console.log("errors", p.errors);
  await p.close();

  const group = 'fieldset[aria-label="Chats this bot can read"]';
  const memory = '[role="switch"][aria-label="Separate memory"]';
  const personal = '#bot-knows-personal [role="switch"]';
  const open = (q) => q.eval(`__mod('components/BotEditor.tsx').then(m => m.openBotProfile('bot_nova01'))`);
  const edit = async (q) => {
    await q.waitFor(`document.querySelector('.bp-facts')`);
    await q.clickText('.bp-actions button', 'Edit');
    await q.waitFor(`document.querySelector(${JSON.stringify(memory)})`);
  };
  const selected = (q) => q.eval(`document.querySelector(${JSON.stringify(`${group} input:checked`)})?.closest('label').textContent.trim()`);
  for (const legacy of [false, true]) {
    await mock(`/__mock/reset${legacy ? '?legacy_bot_chat_access=1&legacy_memory=1' : ''}`);
    const q = await device();
    await q.viewport(344, 780, true, 2);
    await signIn(q, legacy ? 'Older server bot editor' : 'Bot chat access');
    const c = await wsClient('Bot chat access checks');
    const nova = async () => (await c.rpc('list_bots')).result.find((b) => b.id === 'bot_nova01');
    await open(q);
    await edit(q);
    if (legacy) {
      check(!await q.eval(`!!document.querySelector(${JSON.stringify(personal)})`), 'an older server does not show the Personal switch');
      const settings = await q.eval(`(() => {
        const s = document.querySelector(${JSON.stringify(memory)});
        return { switches: document.querySelectorAll(${JSON.stringify(memory)}).length, coupled: s.closest('.setting-row').textContent, separateRow: !!document.querySelector(${JSON.stringify(group)}) };
      })()`);
      check(settings.switches === 1 && !settings.separateRow && settings.coupled.includes('Off shares work memory and lets it read your other non-private chats'), 'older server keeps the coupled Separate memory switch and help', settings);
      await q.click(memory);
      await q.waitFor(`(() => {
        const b = [...document.querySelectorAll('.dialog-actions button')].find(b => b.textContent.includes('Share memory and history'));
        const r = b?.getBoundingClientRect();
        return r && b.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
      })()`);
      await q.clickText(".dialog-actions button", "Share memory and history");
      // Confirmation returns focus to the switch. Wait for the form to be active again before saving.
      await q.waitFor(`!document.querySelector('.dialog-actions') && document.querySelector(${JSON.stringify(memory)})?.getAttribute('aria-checked') === 'false'`);
      await q.clickText('.be-actions button', 'Save');
      await q.waitFor(`!document.querySelector('.be-form')`);
      const b = await nova();
      check(b.own_memory === false && !Object.hasOwn(b, 'read_other_chats') && !Object.hasOwn(b, 'knows_personal'), 'older server saves memory without the new field', b);
      await open(q);
      await q.waitFor(`document.querySelector('.bp-facts')`);
      check(await q.eval(`document.querySelector('.bp-facts').textContent.includes('Tied to Separate memory on this server.')`), 'older server profile still describes the coupled setting');
    } else {
      check(await selected(q) === 'Its own chats and channels', 'existing bot with separate memory starts with its own chats only');
      await q.click(memory);
      check(await selected(q) === 'Its own chats and channels', 'changing work memory does not change the chat choice');
      await q.click(memory);
      check(await q.eval(`document.querySelector('[aria-label="Share my profile"]').closest('.setting-row').textContent.includes('read and update')`), 'profile sharing says it allows updates');
      await q.waitFor(`document.querySelector(${JSON.stringify(personal)})`);
      check(await q.eval(`document.querySelector(${JSON.stringify(personal)}).getAttribute('aria-checked') === 'false'`), 'existing bot with no explicit Personal grant is off');
      await q.click(personal);
      await q.click(`${group} input[value=other]`);
      await q.clickText('.dialog-actions button', 'Allow other chats');
      await q.clickText('.be-actions button', 'Save');
      await q.waitFor(`!document.querySelector('.be-form')`);
      const b = await nova();
      check(b.read_other_chats === true && b.own_memory && b.share_user_profile, 'chat access saves without changing memory or the profile setting', b);
      check(b.knows_personal === true, 'Personal is saved with the bot');
      const { read_other_chats: _, knows_personal: _personal, ...old } = b;
      const saved = await c.rpc('save_bot', { bot: old });
      check(saved.result?.read_other_chats === true, 'mock preserves the explicit grant when an old client saves');
      check(saved.result?.knows_personal === true, 'mock also preserves Personal when an old client saves');
      await open(q);
      await q.waitFor(`document.querySelector('.bp-facts')`);
      check(await q.eval(`document.querySelector('.bp-facts').textContent.includes('Also my other non-private chats.')`), 'profile shows the saved choice and the private-chat limit');
      await edit(q);
      check(await selected(q) === 'Also my other non-private chats', 'reopening Edit restores the saved choice');
      await q.click(`${group} input[value=own]`);
      await q.clickText('.be-actions button', 'Save');
      await q.waitFor(`!document.querySelector('.be-form')`);
      check((await nova()).read_other_chats === false, 'saving the narrower choice removes the grant');
      check((await nova()).knows_personal === true, 'changing chat access does not remove Personal');
      await q.eval(`__mod('lib/ui.ts').then(m => m.openBotEditor(null))`);
      await openMore(q);
      await q.waitFor(`document.querySelector('#bot-chat-access')`);
      check(await selected(q) === 'Its own chats and channels', 'new bots default to the narrower choice');
      await q.waitFor(`document.querySelector(${JSON.stringify(personal)})`);
      check(await q.eval(`document.querySelector(${JSON.stringify(personal)}).getAttribute('aria-checked') === 'false'`), 'new bots do not know personal things by default');
    }
    c.close();
    await q.close();
  }

  // The model row is the bot's model for all its chats, and says which of them are on another one.
  {
    await mock('/__mock/reset');
    const q = await device();
    await q.viewport(412, 915, true, 2);
    await signIn(q, 'Bot model row');
    const c = await wsClient('Bot model row checks');
    const help = () => q.eval(`document.querySelector('.bot-model-help')?.textContent.trim() ?? ''`);
    const fold = '[data-bot-section="working"] > button';
    await open(q);
    await q.waitFor(`document.querySelector('.bp-facts')`);
    await q.clickText('.bp-actions button', 'Edit');
    await q.waitFor(`document.querySelector(${JSON.stringify(fold)})`);
    if (await q.eval(`document.querySelector(${JSON.stringify(fold)}).getAttribute('aria-expanded') !== 'true'`)) await q.click(fold);
    await q.waitFor(`document.querySelector('.bot-model-help')`);
    check(await q.eval(`document.querySelector('#bot-model .field-label').textContent.trim()`) === 'Model', 'model row: named for all the bot’s chats, not only new ones');
    check(await help() === 'Its chats switch to this at their next message, except chats where you picked another model.', 'model row: says its chats follow it, none on another model', await help());
    await c.rpc('create_session', { bot_id: 'bot_nova01', model: { provider: 'anthropic', model: 'claude-haiku-5' }, cwd: null, title: null, private: false });
    await q.waitFor(`document.querySelector('.bot-model-help').textContent.includes('another model now')`);
    check((await help()).endsWith('another model. 1 chat is on another model now.'), 'model row: counts the chat on another model', await help());
    // The count compares with what the choice over it shows (the draft), not the saved model: pick a
    // model whose count differs between the two, and the help says the draft's count.
    const pick = await q.eval(`__mod('lib/store.ts').then(m => {
      const chats = Object.values(m.state.sessions).filter(x => x.info.bot_id === 'bot_nova01' && !x.info.archived).map(x => x.info.model);
      const saved = m.state.bots?.find?.(x => x.id === 'bot_nova01')?.model ?? m.state.server?.default_model;
      const off = (ref) => chats.filter(c => c.provider !== ref.provider || c.model !== ref.model).length;
      const names = m.state.providers.flatMap(p => p.models.map(x => x.name));
      for (const p of m.state.providers) if (p.authenticated && !p.offline) for (const x of p.models) {
        const ref = { provider: p.id, model: x.id };
        if (saved && off(ref) !== off(saved) && names.filter(n => n === x.name).length === 1) return { value: x.name, draft: off(ref), saved: off(saved) };
      }
      return { value: null, chats: chats.length, saved: !!saved };
    })`);
    if (pick.value) await chooseModel(q, pick.value);
    check(!!pick.value && (await chosen(q, 'Model')).startsWith(pick.value), 'model row: the model picked in the menu is the one it says', [pick, await chosen(q, 'Model')]);
    const said = (n) => n ? (n === 1 ? '1 chat is on another model now.' : `${n} chats are on another model now.`) : null;
    await q.waitFor(`document.querySelector('.bot-model-help').textContent.trim() ${pick.draft ? `.endsWith(${JSON.stringify(said(pick.draft))})` : `.endsWith('another model.')`}`, 3000).catch(() => {});
    const now = await help();
    check(!!pick.value && (pick.draft ? now.endsWith(said(pick.draft)) : !now.includes('another model now')),
      'model row: the count compares with the model the row shows, not the saved one', { pick, help: now });
    const fit = await q.eval(`(() => { const r = document.querySelector('.bot-model-help').getBoundingClientRect(), f = document.querySelector('.be-form'); return { right: r.right, w: innerWidth, over: f.scrollWidth > f.clientWidth + 1 }; })()`);
    check(fit.right <= fit.w && !fit.over, 'model row: the help wraps inside the form on a phone', fit);
    c.close();
    await q.close();
  }

  // A bot's start page: the first messages somebody wrote for it, never a guess from its words, and Profile and Edit
  // for a finger.
  {
    await mock('/__mock/reset');
    const c = await wsClient('Bot start page'), q = await device();
    await q.viewport(344, 882, true, 2);
    await signIn(q, 'Bot start page');
    const bot = (await c.rpc('list_bots')).result[0];
    const start = async (starters) => {
      const made = (await c.rpc('save_bot', { bot: { ...bot, id: '', handle: starters.length ? 'fern' : 'moss', name: starters.length ? 'Fern' : 'Moss', role: 'Knows when each of my plants needs water', instructions: '', starters } })).result;
      const chat = (await c.rpc('create_session', { bot_id: made.id, model: null, cwd: null, title: null, private: false })).result;
      await q.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${JSON.stringify(chat.id)}, { pane: m.workspace.focused() }))`);
      await q.waitFor(`document.querySelector('.pane.focused .bot-name-big')?.textContent === ${JSON.stringify(made.name)}`);
      const page = await q.eval(`(() => { const h = document.querySelector('.pane.focused .bot-hero'); return { offers: [...h.querySelectorAll('.suggestion')].filter((e) => e.getClientRects().length).map((e) => e.textContent), small: [...h.querySelectorAll('.bot-greet-meta .link-btn')].filter((e) => e.offsetWidth < 44 || e.offsetHeight < 44).map((e) => e.textContent), buttons: h.querySelectorAll('.bot-greet-meta .link-btn').length }; })()`);
      await q.shot(`${SHOTS}/bot-start-${starters.length}-344.png`);
      await q.eval(`__mod('components/BotEditor.tsx').then((m) => m.openBotProfile(${JSON.stringify(made.id)}))`);
      await q.waitFor(`document.querySelector('.bp-facts')`);
      page.profile = await q.eval(`({ asks: document.querySelector('.bot-profile').textContent.includes('Try asking'), offers: [...document.querySelectorAll('.bp-starters .suggestion')].map((e) => e.textContent) })`);
      await q.eval(`history.back()`);
      await q.waitFor(`!document.querySelector('.bot-profile')`);
      return page;
    };
    const plain = await start([]);
    check(!plain.offers.length && !plain.profile.asks && !plain.profile.offers.length, 'a bot nobody wrote first messages for offers none: “plants” is not “Plan my day”', plain);
    check(plain.buttons === 2 && !plain.small.length, 'Profile and Edit on its start page are big enough for a finger', plain);
    const own = await start(['Who needs water today?', 'What is wrong with this leaf?']);
    check(own.offers.join() === 'Who needs water today?,What is wrong with this leaf?' && own.profile.asks && own.profile.offers.join() === own.offers.join(), '…and one that has some offers exactly those', own);
    check(!q.errors.length, 'no page errors (start page)', q.errors);
    c.close();
    await q.close();
  }
  finish();
});
