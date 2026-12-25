import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then((u) => { ${js} })`);
const layout = ".settings-layout";
const search = ".settings-search input";
const safety = ".settings-body .sec";
const inspect = (p, selector) => p.eval(`(() => {
  const e = document.querySelector(${JSON.stringify(selector)});
  if (e) e.scrollIntoView({ block: 'center' });
  return !!e;
})()`);

const active = (p, sel) => p.waitFor(`document.activeElement?.matches(${JSON.stringify(sel)})`, 6000);
const key = (p, k, code) => p.key(k, k, 0, code);
const result = (p, id) => p.waitFor(`document.querySelector('[data-setting-result="${id}"]')`, 8000);
const find = async (p, text, id) => {
  await p.click(search);
  await p.key("a", "KeyA", 2, 65);
  await p.type(text);
  if (id) await result(p, id);
};

async function botRoutes(p) {
  const query = () => p.eval(`document.querySelector('${search}')?.value`);
  const expectEditor = (name) => p.waitFor(`document.querySelector('.bot-editor h2')?.textContent === 'Edit ${name}'`, 8000);
  await key(p, "Enter", 13);
  await p.waitFor(`document.querySelector('.settings-target-panel')?.textContent.includes('@forge')`);
  check(await p.eval(`!document.querySelector('.bot-editor') && document.querySelectorAll('.settings-target-panel button').length > 1`), "several bots: nothing chosen for me");
  await active(p, ".settings-head h3");
  await key(p, "Tab", 9); // Close
  await key(p, "Tab", 9); // first bot
  const picked = await p.eval(`document.activeElement?.closest('.settings-target-panel') && document.activeElement.textContent.split(' · ')[0]`);
  check(!!picked, "keyboard walks from the heading to the bot list", picked);
  await key(p, "Enter", 13);
  await expectEditor(picked);
  await active(p, "#bot-chat-access");
  check(await p.eval(`(() => { const r = document.activeElement.getBoundingClientRect(); const el = document.elementFromPoint(r.left + 5, r.top + 5); return document.activeElement.contains(el); })()`), "the chosen editor focuses the visible access row");
  await key(p, "Escape", 27);
  await active(p, ".settings-target-panel button");
  check(await p.eval(`document.activeElement.textContent.startsWith(${JSON.stringify(picked)})`), "Escape returns to the same bot in the picker");
  await p.eval(`history.back()`);
  await active(p, search);
  check((await query()) === "read other chats", "system Back restores the search query and focus");

  const c = await wsClient("UX IA bot fixture");
  const bots = (await c.rpc("list_bots")).result;
  const keep = bots.find((b) => b.handle === "scout");
  for (const b of bots) if (b !== keep) await c.rpc("delete_bot", { id: b.id });
  await p.waitFor(`__mod('lib/store.ts').then(m => m.state.bots.length === 1)`);
  await find(p, "bot history", "bot-chat-access");
  await key(p, "Enter", 13);
  await expectEditor(keep.name);
  await active(p, "#bot-chat-access");
  check(true, "one bot: an alias opens the only bot's existing access row");
  await p.eval(`history.back()`);
  await active(p, search);
  check((await query()) === "bot history", "Back from the only bot goes directly to search");

  await c.rpc("delete_bot", { id: keep.id });
  c.close();
  await p.waitFor(`__mod('lib/store.ts').then(m => m.state.bots.length === 0)`);
  await key(p, "Enter", 13);
  check(await p.waitFor(`document.querySelector('.settings-target-panel')?.textContent.includes('No bots yet') && !document.querySelector('.bot-editor')`), "no bots: explains how to start without opening a new editor");
  await active(p, ".settings-head h3");
  await p.click(".settings-back");
  await active(p, search);
  check((await query()) === "bot history", "visible Back also preserves the query");
}

/** The search has said, in its one line, what became of these words. */
const answered = (p, words) => p.waitFor(`document.querySelector('.settings-query [role=status]')?.textContent.includes(${JSON.stringify(words)})`);

async function rowRoutes(p) {
  await find(p, "Samsung side button");
  await answered(p, "Samsung side button");
  check(!await inspect(p, '[data-setting-result="set-phone-assistant"]'), "no Android-only assistant shortcut in a browser");
  for (const [query, id] of [["password access", "saved-password-access"], ["computer permissions", "computer-permissions"],
    ["turn off alerts", "device-notifications"], ["stop the alerts at night", "notification-quiet-hours"], ["permission mode", "new-chat-permission"], ["hide tokens in output", "keep-out"],
    ["make the text bigger", "look-text-size"], ["edit profile", "shared-profile"], ["delete what it knows about me", "shared-profile"], ["work notes", "shared-work-memory"], ["delete skill", "set-skills"],
    ["LAN", "home-network"], ["remote access", "away-access"], ["browser login", "browser-access"],
    ["resume setup", "model-accounts"], ["server version", "app-versions"], ["terms of use", "help-legal"],
    ["SearXNG", "web-search-first"], ["Tavily", "web-search-keys"], ["Chromium", "server-web-browser"],
    ["localhost", "browser-private-sites"], ["web view quality", "browser-picture"], ["headless", "browser-window"],
    ["speech to text", "voice-recognition"], ["voice preview", "voice-reply"], ["voice engine", "voice-route"],
    ["speech language", "voice-language"], ["voice retention", "voice-recordings"],
    ["Whisper", "set-voice-preparation"], ["review transcript", "voice-review"]]) {
    await find(p, query, id);
    await p.click(`[data-setting-result="${id}"]`);
    await active(p, `#${id}`);
    check(true, `“${query}” focuses its row (including a folded Advanced row)`);
    if (id === "new-chat-permission") {
      const details = `#${id} .setting-disclose`;
      await key(p, "Tab", 9); // Details, in the line under the question
      await active(p, details);
      await p.key(" ", "Space", 0, 32);
      check(await p.eval(`document.querySelector('${details}').getAttribute('aria-expanded') === 'true' && !document.getElementById(document.querySelector('${details}').getAttribute('aria-controls')).hidden`), "Space opens Details inline");
      await key(p, "Enter", 13);
      check(await p.eval(`document.querySelector('${details}').getAttribute('aria-expanded') === 'false' && document.activeElement.matches('${details}')`), "Enter closes Details and keeps focus on it");
    }
    await key(p, "Escape", 27);
    await p.waitFor(`document.querySelector('${layout}').dataset.view === 'list'`);
    check(await p.eval(`document.querySelector('${search}').value === ${JSON.stringify(query)}`), "Escape returns to the same query");
  }
  await find(p, "effort", "chat-thinking-effort");
  await key(p, "Enter", 13);
  check(await p.waitFor(`document.querySelector('.settings-target-panel')?.textContent.includes('It is chosen in a chat, beside the model.')`), "without a chat whose model has levels, thinking effort says where it is chosen");
  await p.click(".settings-back");
  await ui(p, `u.setSettingsTab(null)`);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('.pane.focused .pane-head')?.textContent.includes('/healthz')`);
  await ui(p, `u.openSettings()`);
  await p.waitFor(`document.querySelector('${layout}').dataset.view === 'list'`);
  await find(p, "effort", "chat-thinking-effort");
  await key(p, "Enter", 13);
  await active(p, '.pop-model .think-chip.on');
  const at = await p.eval(`({ level: document.activeElement.textContent, between: [...document.querySelectorAll('.settings-target-panel')].filter(e => e.checkVisibility()).map(e => e.textContent).join() })`);
  check(at.level === 'Medium' && !at.between, "an eligible chat opens its real model menu on the current level, with nothing in between", at);
  await p.eval(`history.back()`);
  await active(p, search);
  check(await p.eval(`document.querySelector('${search}').value === 'effort' && !document.querySelector('.pop-model')`), "Back from the model menu restores the search");
  await find(p, "make a backup of my chats");
  await p.waitFor(`document.querySelector('.settings-query [role=status]')`);
  check(await p.eval(`/^Tessera makes no backups/.test(document.querySelector('.settings-query [role=status]').textContent)`), "What Tessera doesn't have is said in a longer question too");
  await find(p, "not a match for any setting xyz");
  check(await answered(p, "not a match for any setting xyz"), "No results: one line says so with the words searched for");
  check(await p.eval(`(() => {
    const said = document.querySelector('.settings-query'), offers = said.querySelectorAll('button').length;
    return offers <= 1 && /^Nothing found/.test(said.querySelector('[role=status]').textContent) === !offers && !/Try searching for|Nearby sections/.test(said.textContent);
  })()`), "No results adds at most one closest section and no examples, and never says “nothing” above it");
  await find(p, "appearence");
  check(await p.eval(`document.querySelectorAll('.settings-query button').length === 1 && document.querySelector('.settings-query button').textContent.includes('Appearance')`), "A miss with a close spelling suggests just the closest section");
}
async function captureSafety(after) {
  for (const [width, height, touch] of [[344, 882, true], [412, 915, true], [840, 900, true], [1440, 900, false]]) {
    for (const theme of ["dark", "light"]) {
      const p = await device();
      await p.viewport(width, height, touch);
      await signIn(p, `Settings ${width} ${theme}`);
      await p.theme(theme);
      await ui(p, `u.openSettings('safety')`);
      await p.waitFor(`document.querySelector('${safety} .advanced-block')`, 8000);
      await sleep(400);
      const shot = (state) => p.shot(`${SHOTS}/${after ? 'after' : 'before'}-safety-${width}-${theme}-${state}.png`);
      await shot("top");
      const advanced = `${safety} .advanced-block .disclosure`;
      await inspect(p, advanced);
      await p.click(advanced);
      await inspect(p, `${safety} .advanced-block`);
      if (after) {
        const shape = await p.eval(`(() => {
          const body = document.querySelector('.settings-body');
          const controls = [...body.querySelectorAll('.perm-card, .setting-disclose, .setting-row .toggle, .advanced-block .disclosure, .page-row')], words = '.setting-disclose', small = '.toggle, .advanced-block .disclosure';
          // What a finger or the pointer really reaches: Details is a word in a line, a switch and the line that opens more keep their size, their reach goes past them.
          const reach = (e) => {
            e.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
            let up = 0, down = 0;
            while (up < 40 && e.contains(document.elementFromPoint(x, y - up - 1))) up++;
            while (down < 40 && e.contains(document.elementFromPoint(x, y + down + 1))) down++;
            return up + down + 1;
          };
          const b = body.getBoundingClientRect();
          return { scroll: body.scrollWidth - body.clientWidth,
            clipped: controls.some(e => { const r = e.getBoundingClientRect(); return r.left < b.left - 1 || r.right > b.right + 1; }),
            height: Math.min(...controls.filter(e => !e.matches(words + ',' + small)).map(e => e.getBoundingClientRect().height)),
            reached: controls.filter(e => e.matches(small)).map(reach),
            disclosures: controls.filter(e => e.matches(words)).map(reach),
            rules: [...body.querySelectorAll('.sec-list > * + *')].map(e => getComputedStyle(e).borderTopWidth) };
        })()`);
        check(shape.scroll <= 1 && !shape.clipped, `${width} ${theme}: no horizontal overflow`, shape);
        check(shape.height >= 43.99 && shape.reached.length > 1 && shape.reached.every(h => h >= 43) && shape.rules.length >= 2 && shape.rules.every(r => r === "1px"), `${width} ${theme}: 44 px controls and 1 px rules between the rows of the list`, shape);
        check(shape.disclosures.length > 0 && shape.disclosures.every(h => h >= (touch ? 43 : 23)), `${width} ${theme}: Details can be reached by a finger, and by a pointer without aiming`, shape);
      }
      await shot("advanced");
      check(p.errors.length === 0, `${width} ${theme}: no browser errors`, p.errors);
      await p.close();
    }
  }
}

run(async () => {
  await mock("/__mock/reset");
  const p = await device();
  await p.viewport(412, 915, true);
  await signIn(p, "Settings search");
  await p.theme("dark");
  await ui(p, `u.openSettings()`);
  await p.waitFor(`document.querySelector('${layout}')`, 8000);
  const after = await p.eval(`__mod('lib/ui.ts').then((u) => !!u.settingsTarget)`);
  if (after) check(await p.eval(`!performance.getEntriesByType('resource').some(e => e.name.includes('/settings/searchIndex'))`), "the search index has not been requested just by opening Settings");
  await p.click(search);
  await p.type("read other chats");
  if (after) await result(p, "bot-chat-access");
  await sleep(500);
  await p.shot(`${SHOTS}/${after ? 'after' : 'before'}-search-412-dark.png`);
  if (after) {
    check(await p.eval(`performance.getEntriesByType('resource').some(e => e.name.includes('/settings/searchIndex'))`), "typing loads the index");
    await botRoutes(p);
    await rowRoutes(p);
    check(p.errors.length === 0, "search and destinations have no browser errors", p.errors);
    await mock("/__mock/reset");
  }
  await p.close();
  await captureSafety(after);
  finish();
});
