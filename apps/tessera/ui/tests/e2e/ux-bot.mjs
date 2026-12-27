import { SHOTS, check, device, finish, mock, openChoice, openMore, run, signIn, sleep, wsClient } from "./cdp.mjs";

const FORGE = "bot_forge1";
const ui = (p, action) => p.eval(`__mod('lib/ui.ts').then(m => m.${action})`);
const botUI = (p, action) => p.eval(`__mod('components/BotEditor.tsx').then(m => m.${action})`);
const el = (selector) => `document.querySelector(${JSON.stringify(selector)})`;

async function capture(p, tag, screen, selector, width) {
  await p.waitFor(el(selector));
  await p.eval(`document.activeElement?.blur()`);
  await sleep(200);
  if (width !== 840) await p.shot(`${SHOTS}/${screen}-${tag}.png`);
  const geometry = await p.eval(`(() => {
    const e = ${el(selector)};
    return { height: e.clientHeight, content: e.scrollHeight, overflow: e.scrollWidth - e.clientWidth };
  })()`);
  console.log(`${screen} ${tag} ${JSON.stringify(geometry)}`);
  return geometry;
}

const click = (p, selector) => p.click(selector);
const fold = (p, key) => p.eval(`${el(`[data-bot-section="${key}"] > .bot-fold-toggle`)}.click()`);
const answer = async (p, text) => {
  await p.waitFor(el(".dialog-actions"));
  await p.eval(`(() => {
    const b = [...document.querySelectorAll('.dialog-actions button')].find(e => e.textContent.trim() === ${JSON.stringify(text)});
    if (!b) throw Error('Missing confirmation action');
    b.click();
  })()`);
  await p.waitFor(`!${el(".dialog-actions")}`);
};
const fill = (p, selector, value) => p.eval(`(() => {
  const e = ${el(selector)};
  e.value = ${JSON.stringify(value)};
  e.dispatchEvent(new Event('input', {bubbles: true}));
})()`);

async function scenarios(p, tag, width, theme) {
  const c = await wsClient(`Bot fixture ${tag}`);
  const rpc = async (method, params) => {
    const out = await c.rpc(method, params);
    if (out.error) throw new Error(out.error.message);
    return out.result;
  };
  const forge = async () => (await rpc("list_bots")).find((b) => b.id === FORGE);
  const isOn = (label) => p.eval(`${el(`[role=switch][aria-label="${label}"]`)}.getAttribute('aria-checked') === 'true'`);
  const edit = async () => {
    await ui(p, `openBotEditor('${FORGE}')`);
    await p.waitFor(el("#bot-chat-access"));
  };
  const memory = '[role=switch][aria-label="Separate memory"]';
  const profile = '[role=switch][aria-label="Share my profile"]';
  await botUI(p, `openBotProfile('${FORGE}')`);
  await p.waitFor(el(".bp-access-link"));
  await click(p, ".bp-access-link");
  check(await p.waitFor(`document.activeElement?.id === 'bot-chat-access'`), `${tag}: profile opens and focuses the single access writer`);
  const g = await p.eval(`(() => {
    const a = ${el(memory)}.getBoundingClientRect(), b = ${el(profile)}.getBoundingClientRect();
    const footer = ${el(".be-actions .btn-primary")}.getBoundingClientRect();
    return { aligned: Math.abs(a.right - b.right) < 1, height: footer.height, pinned: footer.bottom <= innerHeight,
      radios: [...document.querySelectorAll('#bot-chat-access .setting-choice')].every(e => e.offsetHeight >= 44),
      before: !!(${el("#be-name")}.compareDocumentPosition(${el("#bot-chat-access")}) & Node.DOCUMENT_POSITION_FOLLOWING),
      gallery: !!${el(".be-avatar .mavp")}, folded: ${el("#bot-computers")}.getAttribute('aria-expanded') === 'false' };
  })()`);
  check(g.aligned && g.pinned && (width <= 700 ? g.height >= 44 : Math.abs(g.height - 32) < 1) && g.radios && g.before && !g.gallery && g.folded, `${tag}: order, switch alignment, 44px choices and Save as high as every button, sticky`, g);
  // Four combinations across the matrix, including persistence and an independent chat choice.
  const own = width <= 412, share = theme === "light";
  if (await isOn("Separate memory") !== own) await click(p, memory);
  if (await isOn("Share my profile") !== share) await click(p, profile);
  const past = '#bot-chat-access input[value="other"]';
  const other = () => p.eval(`${el(past)}.checked`);
  if (!(await other())) {
    await click(p, past);
    await answer(p, "Cancel");
    check(!(await other()), `${tag}: declining broader access preserves the selection`);
    await click(p, past);
    await answer(p, "Allow other chats");
  }
  await p.clickText(".be-actions button", "Save");
  await p.waitFor(`!${el(".be-form")}`);
  const saved = await forge();
  check(saved.own_memory === own && saved.share_user_profile === share && saved.read_other_chats === true, `${tag}: saved memory/profile combination and independent access`);

  await edit();
  await fold(p, "knowledge");
  await p.waitFor(el(".bot-import-help"));
  check(await p.eval(`${el(".bot-import-help")}.textContent.includes('other bots') && ${el(".bot-import-help")}.textContent.includes('does not delete')`), `${tag}: import audience and Cancel effect visible before import`);
  check(await p.eval(`(() => {
    const link = ${el('.kn-actions [aria-describedby="bot-link-help"]')};
    const copy = ${el('.kn-actions [aria-describedby="bot-import-help"]')};
    return link.textContent.includes('Link notes') && link.parentElement.textContent.includes('hidden from other agents') &&
      !link.parentElement.querySelector('.bot-import-help') && copy.textContent.includes('Import as a note now') && !!copy.parentElement.querySelector('.bot-import-help');
  })()`), `${tag}: linking and importing explain their own consequences`);
  const drop = () => p.eval(`(() => {
    const data = new DataTransfer();
    data.items.add(new File(['Mock review text'], 'Bot sample.txt', {type: 'text/plain'}));
    ${el(".kn")}.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:data}));
  })()`);
  const note = async () => (await rpc("list_notes")).find((n) => n.title === "Bot sample");
  await drop();
  await p.waitFor(el('.dialog-text'));
  check(await p.eval(`['shared note', 'syncs to your devices', 'other bots on this server', 'drops the link but does not delete the note'].every(s => ${el('.dialog-text')}.textContent.includes(s))`), `${tag}: confirmation keeps sharing, sync and cancellation consequences`);
  await answer(p, "Cancel");
  check(!(await note()), `${tag}: cancelling an import writes no note`);
  await drop();
  await answer(p, "Import now");
  await p.waitFor(`${el(".kn-title")}?.textContent === 'Bot sample'`);
  const imported = await note();
  check(!!imported && !imported.keep_from_agents && !(await forge()).knowledge.includes(imported.id), `${tag}: a shared note exists immediately, but its bot link is not yet saved`);
  await fold(p, "tools");
  const tools = '.bot-tool-list';
  check(await p.eval(`(() => {
    const d = ${el(tools)}, summary = d.querySelector('summary');
    return !d.open && d.previousElementSibling.matches('.tool-preset.active') && summary.textContent.includes('View 25 Coding tools') &&
      d.offsetHeight === summary.offsetHeight && !d.querySelector('ul').checkVisibility();
  })()`), `${tag}: Coding inventory starts folded beside the selected preset`);
  await click(p, tools + ' summary');
  check(await p.eval(`${el(tools)}.open && document.querySelectorAll('${tools} li').length === 25 && ${el(tools)}.innerText.includes('Run shell commands')`), `${tag}: the disclosure lists the 25 Coding tools`);
  await p.clickText('.tool-preset .tp-label', 'Read-only');
  check(await p.eval(`!${el(tools)}.open && ${el(tools + ' summary')}.textContent.includes('View 9 Read-only tools') && ${el(tools)}.textContent.includes('Read and write notes')`), `${tag}: selecting a new preset closes the inventory and includes the linked note`);
  await p.clickText('.tool-preset .tp-label', 'Coding');
  await p.clickText(".tool-preset", "Custom");
  check(await p.eval(`!${el(tools)} && !!${el('.tool-checks')}`), `${tag}: Custom only shows the editable list`);
  const input = (name) => `[...document.querySelectorAll('.tool-check')].find(e => e.querySelector('.mono').textContent === '${name}')?.querySelector('input')`;
  if (await p.eval(`${input("note")}.checked && !${input("note")}.disabled`)) await p.eval(`${input("note")}.click()`);
  check(await p.eval(`${input("note")}.checked && ${input("note")}.disabled && ${el(".bot-note-add")}.textContent.includes('automatically')`), `${tag}: a Custom preset cannot remove the linked-note tool`);
  if (await p.eval(`${input("recall")}.checked`)) await p.eval(`${input("recall")}.click()`);
  check(await p.eval(`${el("#bot-chat-access .setting-help")}.textContent.includes('off in Available tools')`), `${tag}: unavailable recall is not sold as an active grant`);
  await p.clickText(".be-actions button", "Cancel");
  await answer(p, "Keep editing");
  check(await p.eval(`!!${el(".kn-title")}`), `${tag}: declining discard preserves the draft`);
  await p.clickText(".be-actions button", "Cancel");
  await answer(p, "Discard changes");
  await p.waitFor(`!${el(".be-form")}`);
  check((await note())?.id === imported.id && !(await forge()).knowledge.includes(imported.id) && (await forge()).tools === saved.tools, `${tag}: leaving discards tool and link edits, not the created note`);

  await ui(p, "openBotEditor(null)");
  await openMore(p);
  await p.waitFor(el("#bot-chat-access"));
  check(await p.eval(`${el('#bot-chat-access input[value="own"]')}.checked && !${el(".tpl-card")}`), `${tag}: a new bot defaults to own chats and the chooser starts folded`);
  await fold(p, "templates");
  await p.clickText(".tpl-card", "Personal assistant");
  const jobs = async () => (await rpc("list_jobs")).length;
  const count = await jobs();
  check(await p.eval(`!${el(".tpl-duty input")}.checked && ${el(".tpl-duty")}.textContent.includes('server’s time zone')`), `${tag}: the template's recurring task is an explicit unchecked option`);
  check(await p.eval(`(() => {
    const row = ${el('.tpl-duty')}, box = row.querySelector('input');
    return row.offsetHeight >= 44 && box.offsetWidth >= 16 && box.offsetHeight >= 16 && /\\b8:00\\sAM\\b/.test(row.innerText) &&
      row.innerText.includes('Model fees may apply') && row.innerText.includes('new chat') && !${el('.bot-template-task details')}.open;
  })()`), `${tag}: visible checkbox and tappable label, with schedule and cost before opt-in`);
  await click(p, '.bot-template-task summary');
  check(await p.eval(`!${el('.tpl-duty input')}.checked && ${el('.bot-template-task')}.innerText.includes('Brief me on today') && ${el('.bot-template-task')}.innerText.includes('Default permissions')`), `${tag}: checking the prompt and permissions does not opt in`);
  if (theme === 'light') await click(p, '.tpl-duty strong');
  await p.clickText(".be-actions button", "Create and edit");
  await p.waitFor(`!${el(".be-templates")}`);
  check(await jobs() === count + (theme === "light" ? 1 : 0), `${tag}: only the explicit opt-in creates a recurring task`);
  await ui(p, "setBotEditor(null)");

  await ui(p, "openChannelEditor([])");
  await p.waitFor(el(".channel-editor"));
  check(await p.eval(`!${el('.member-card[aria-checked="true"]')} && ${el(".channel-audience")}.textContent.includes('before they joined')`), `${tag}: no silent recipients; earlier-post audience is visible before posting`);
  await p.clickText(".member-card", "Forge");
  check(await p.eval(`${el('.member-card[aria-checked="true"]')}.textContent.includes(${JSON.stringify(own ? "Separate work memory" : "shared work memory")})`), `${tag}: a member's own work memory choice is shown`);
  await fill(p, '[aria-label="Channel name"]', 'Sample channel');
  await fill(p, '.channel-editor textarea', '@forge hello');
  // A UI transport stub loses the first message, not the channel. It waits there and goes by itself.
  if (width === 344 && theme === "dark") await p.eval(`__mod('lib/store.ts').then(({api}) => {
    const send = api.send;
    api.send = (...args) => { api.send = send; throw Object.assign(Error('Retry fixture'), {code:'not_sent'}); };
  })`);
  await p.clickText(".channel-editor .form-actions button", "Create and post");
  await p.waitFor(`!${el(".channel-editor")}`);
  const channels = (await rpc("list_sessions", { archived: false })).filter((x) => x.title === "Sample channel");
  let log = await rpc("get_session", {session_id: channels[0].id});
  if (width === 344 && theme === "dark") {
    await p.waitFor(`${el(".pane.focused .msg-user.pending")}?.textContent.includes('@forge hello')`, 3000).catch(() => {});
    check(!log.entries.length && await p.eval(`!!${el(".pane.focused .msg-user.pending")}`), `${tag}: a first message that got lost waits in its channel`);
    for (let i = 0; i < 80 && !log.entries.some((e) => e.kind === "user"); i++) { await sleep(100); log = await rpc("get_session", {session_id: channels[0].id}); }
  }
  check(channels.length === 1 && channels[0].members.join() === FORGE && log.entries.filter((e) => e.kind === "user").length === 1, `${tag}: one channel, selected member only, one first post`);
  check(!p.errors.length, `${tag}: no page errors`, p.errors);
  c.close();
}

/** Looking for a note to link with the keyboard open: the field and the first hits stand above Cancel and Save. */
async function finder(w, h) {
  await mock("/__mock/reset");
  const c = await wsClient(`Notes for the finder ${w}`);
  for (const title of ["Opening hours", "Gate codes", "Seed order", "Watering plan", "Prices"]) await c.rpc("save_note", { id: null, title, content: `# ${title}\n\nWritten for the shed.`, base_version: null });
  const p = await device();
  await p.viewport(w, h, true, 2);
  await signIn(p, `Finder ${w}`);
  await ui(p, `openBotEditor('${FORGE}')`);
  await p.waitFor(el(".be-form"));
  await fold(p, "knowledge");
  await p.waitFor(el(".kn-actions .btn"));
  const press = async (selector) => { const b = await p.box(selector); await p.tap(b.cx, b.cy); await sleep(300); };
  await press(".kn-actions .btn");
  await press(".kn-search input");
  await p.viewport(w, Math.round(h * 0.56), true, 2);
  await sleep(400);
  await p.type("e");
  await sleep(300);
  const sight = await p.eval(`(() => {
    const top = ${el(".be-form")}.getBoundingClientRect().top, bottom = ${el(".be-actions")}.closest('.form-foot').getBoundingClientRect().top;
    return { typing: document.activeElement === ${el(".kn-search input")}, hits: document.querySelectorAll('.kn-option').length,
      seen: [${el(".kn-search")}, ...[...document.querySelectorAll('.kn-option')].slice(0, 2)].map((e) => { const r = e.getBoundingClientRect(); return r.top >= top && r.bottom <= bottom; }) };
  })()`);
  await p.shot(`${SHOTS}/find-a-note-${w}.png`);
  check(sight.typing && sight.hits > 2 && sight.seen.every(Boolean), `${w}: with the keyboard open "Find a note" and its first hits are in sight`, sight);
  check(!p.errors.length, `${w}: no page errors`, p.errors);
  await p.close();
  c.close();
}

/** A new name takes the one for mentions along, in plain sight beside it, unless somebody chose that one. */
async function renamed(w, h, touch) {
  await mock("/__mock/reset");
  const c = await wsClient(`Renamer ${w}`), NOVA = "bot_nova01";
  const bot = async (id) => (await c.rpc("list_bots")).result.find((b) => b.id === id);
  const p = await device();
  await p.viewport(w, h, touch, touch ? 2 : 1);
  await signIn(p, `Renamed ${w}`);
  const edit = async (field, value) => {
    await ui(p, `openBotEditor('${NOVA}')`);
    await p.waitFor(el("#be-name"));
    await sleep(500);
    await fill(p, field, value);
    const says = await p.eval(`${el("#be-handle")}.value`);
    await p.shot(`${SHOTS}/renamed-${w}-${says}.png`);
    await p.clickText(".be-actions button", "Save");
    await p.waitFor(`!${el(".be-form")}`);
    return [says, (await bot(NOVA)).handle];
  };
  const first = await edit("#be-name", "Stockroom");
  check(first.join() === "stockroom,stockroom", `${w}: a renamed bot is mentioned by its new name, and the form shows it`, first);
  check((await bot(FORGE)).can_message.join() === "stockroom", `${w}: whoever may message it still may`, (await bot(FORGE)).can_message);
  await edit("#be-handle", "stock");
  const chosen = await edit("#be-name", "Back room");
  check(chosen.join() === "stock,stock", `${w}: a name for mentions that somebody chose stays`, chosen);
  await ui(p, "openBotEditor(null)");
  await p.waitFor(el("#be-name"));
  await sleep(500);
  await fill(p, "#be-name", "Till");
  await openMore(p);
  await fill(p, "#be-handle", "till-2");
  const typed = await p.eval(`${el("#be-handle")}.value`);
  check(typed === "till-2", `${w}: what is typed as the name for mentions of a new bot stays there`, typed);
  check(!p.errors.length, `${w}: no page errors`, p.errors);
  await p.close();
  c.close();
}

run(async () => {
  for (const [w, h] of [[344, 882], [822, 1316]]) await finder(w, h);
  for (const [w, h, touch] of [[412, 915, true], [1440, 900, false]]) await renamed(w, h, touch);
  for (const behavior of [false, true]) for (const [width, height] of [[344, 780], [412, 915], [840, 1050], [1440, 900]]) {
    for (const theme of ["dark", "light"]) {
      const tag = `${width}-${theme}`;
      await mock("/__mock/reset");
      const p = await device();
      await p.viewport(width, height, width < 600);
      await signIn(p, `Menu review ${tag}`);
      await p.theme(theme);
      await ui(p, `openBotEditor('${FORGE}')`);
      await p.waitFor(el(".be-form"));
      const converted = await p.eval(`!!${el('[data-bot-section="appearance"]')}`);
      if (behavior) {
        if (converted) {
          await ui(p, "setBotEditor(null)");
          await scenarios(p, tag, width, theme);
        }
        await p.close();
        continue;
      }
      const g = await capture(p, tag, "edit-bot", ".be-form", width);
      check(g.overflow <= 1, `${tag}: bot form fits`);
      if (converted) {
        for (const [key, target] of [['knowledge', '.kn'], ['tools', '.tool-presets']]) {
          await fold(p, key);
          await p.waitFor(el(target));
          await p.eval(`${el(target)}.scrollIntoView({block:'center', behavior:'instant'})`);
          const section = await capture(p, tag, key, '.be-form', width);
          check(section.overflow <= 1, `${tag}: ${key} fits`);
        }
      }
      const folder = converted ? "[data-bot-section=working]" : "[aria-label='Separate memory']";
      if (converted) await p.click(`${folder} > .bot-fold-toggle`);
      await p.eval(`${el(converted ? "#bot-starting-folder" : folder)}.scrollIntoView({block:'center'})`);
      await capture(p, tag, "edit-bot-details", ".be-form", width);
      if (converted) {
        const permission = '.bot-permission details';
        check(await p.eval(`(() => {
          const d = ${el(permission)};
          const label = document.createRange();
          label.selectNodeContents(d.querySelector('summary span:last-of-type'));
          return !d.open && d.querySelector('summary').innerText.includes('without asking') && label.getClientRects().length === 1;
        })()`), `${tag}: the YOLO warning stands under the choice`);
        await openChoice(p, 'When should it ask you?');
        const choices = await p.eval(`[...document.querySelectorAll('.menu-pop .menu-item')].map(r => ({ name: r.querySelector('.menu-label').textContent, says: r.querySelector('.menu-desc')?.textContent ?? '', on: r.getAttribute('aria-checked') === 'true' || !!r.querySelector('.menu-check'),
          fits: r.scrollWidth <= r.clientWidth + 1 && r.getBoundingClientRect().right <= innerWidth && (innerWidth > 700 || r.offsetHeight >= 44) }))`);
        check(choices.map(c => c.name).join() === 'Default,Ask me,YOLO,Read-only' && choices.every(c => c.fits && c.says) && choices.filter(c => c.on).map(c => c.name).join() === 'YOLO' && choices[2].says.includes('without asking'), `${tag}: the four choices fit, each with what it means`, choices);
        await p.key('Escape','Escape',0,27);
        await p.waitFor(`!document.querySelector('.menu-pop')`);
        await click(p, permission + ' summary');
        check(await p.eval(`['the files that hold your passwords', 'computers set to ask', 'like Ask me', 'scheduled task'].every(s => ${el(permission)}.innerText.includes(s))`), `${tag}: Details keeps YOLO exceptions and separate task settings`);
      }
      await ui(p, "setBotEditor(null)");
      await botUI(p, `openBotProfile('${FORGE}')`);
      await capture(p, tag, "profile", ".bp", width);
      const access = await p.eval(`(() => {
        const row = ${el(".bp-access-link")}, [sign, words, arrow, ...more] = [...row.children].map((e) => e.getBoundingClientRect()), says = row.querySelector('.setting-help');
        return { more: more.length, beside: sign.right <= words.left && words.right <= arrow.left, level: [sign, arrow].every((r) => r.top >= words.top && r.bottom <= words.bottom), whole: says.scrollWidth <= says.clientWidth };
      })()`);
      check(!access.more && access.beside && access.level && access.whole, `${tag}: "Chats this bot can read" is one row, sign, words and arrow, and nothing of it is cut off`, access);
      await ui(p, "setBotEditor(null)");
      await botUI(p, "openBotTemplate('assistant')");
      await capture(p, tag, "template", ".be-form", width);
      await ui(p, "setBotEditor(null)");
      await ui(p, `openChannelEditor(['${FORGE}'])`);
      const channel = await capture(p, tag, "channel", ".channel-editor .modal-body", width);
      check(channel.overflow <= 1, `${tag}: channel form fits`);
      await ui(p, "setChannelEditor(null)");
      await p.close();
    }
  }
  finish();
});
