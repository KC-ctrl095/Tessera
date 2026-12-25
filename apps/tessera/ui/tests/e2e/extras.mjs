// Engine additions: search API keys, usage cost, done-when criteria, harness notes, model fallback notice.
import { MOCK, SHOTS, check, device, finish, mock, optionsPage, run, signIn, sleep, wsClient, unfold } from "./cdp.mjs";
import { showSqlitePlan } from "./sqlite-plan.mjs";

run(async () => {
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 375, 812, true]]) {
    for (const theme of ["dark", "light"]) {
      await mock("/__mock/reset");
      await mock("/__mock/mosaics/reset");
      const p = await device();
      await p.viewport(w, h, mobile, mobile ? 2 : 1);
      await signIn(p, `Extras ${label}`);
      await p.theme(theme);
      // SQLite chat: fallback notice, completion check, criteria, cost
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_8c1f2a9d4e70', { pane: m.workspace.focused() }))`);
      // Read the goal where it was set, before opening the other turns for their notices.
      await showSqlitePlan(p);
      // Opened, the plan is its checklist: the goal's details wait behind one line at its foot.
      const checks = '.pane.focused .transcript .goal-details .plan-check';
      const closed = await p.eval(`({ checks: document.querySelectorAll('${checks}').length, line: document.querySelector('.pane.focused .goal-summary')?.getAttribute('aria-expanded') ?? null })`);
      check(closed.checks === 0 && closed.line === 'false', `${label}/${theme}: done-when criteria wait behind the Details line`, closed);
      await p.eval(`document.querySelector('.pane.focused .goal-summary').click()`);
      await p.waitFor(`document.querySelector('${checks}')`);
      await p.eval(`document.querySelector('${checks}').scrollIntoView({ block: 'center' })`);
      await sleep(150);
      const crit = await p.eval(`[...document.querySelectorAll('${checks}')].map(e => e.querySelector('.plan-mark')?.getAttribute('aria-label') ?? null)`);
      check(crit.length === 3 && crit[0] === 'Passed' && crit[1] === 'Could not be checked' && crit[2] === 'Passed', `${label}/${theme}: done-when criteria show their state`, crit);
      await p.shot(`${SHOTS}/extras-criteria-${label}-${theme}.png`);
      // The notices live in the finished turn's work, which is folded.
      await unfold(p);
      await p.eval(`document.querySelector('.pane.focused .harness')?.scrollIntoView({ block: 'center' })`);
      await sleep(300);
      const sw = await p.eval(`document.querySelector('.pane.focused .notice-switch')?.textContent`);
      const hn = await p.eval(`document.querySelector('.pane.focused .harness-head')?.textContent`);
      const raw = await p.eval(`[...document.querySelectorAll('.pane.focused .msg-user')].some(e => e.textContent.includes('[Completion check]'))`);
      if (theme === "dark") {
        check(/Continued with/.test(sw ?? "") && /failed/.test(sw ?? ""), `${label}: the model switch reads as one calm line (${sw})`);
        check(!hn && !raw, `${label}: completion protocol is not a system or user row`);
      }
      await p.shot(`${SHOTS}/extras-harness-${label}-${theme}.png`);
      // cost in the options popover
      await p.click(".pane.focused .opts-btn, .pane.focused .title-menu");
      await sleep(400);
      // The options load on demand: give a busy machine time for them.
      await optionsPage(p, "room");
      // How much room is left and what it cost so far stand on one page.
      const cost = await p.eval(`document.querySelector('.opt-cost')?.textContent ?? null`);
      if (theme === "dark") check(/\$\d/.test(cost ?? ""), `${label}: session cost shows beside the room that is left (${cost})`);
      await p.shot(`${SHOTS}/extras-cost-${label}-${theme}.png`);
      await p.key("Escape", "Escape", 0, 27);
      await sleep(250);
      // a local model's chat shows no cost at all
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_91d0c3e7a8b2', { pane: m.workspace.focused() }))`);
      await sleep(900);
      await p.click(".pane.focused .opts-btn, .pane.focused .title-menu");
      await sleep(300);
      await optionsPage(p, "room");
      const localCost = await p.eval(`document.querySelector('.opt-cost')?.textContent ?? null`);
      if (theme === "dark") check(localCost === null, `${label}: a local model shows no cost (not "$0")`);
      await p.key("Escape", "Escape", 0, 27);
      await sleep(200);
      // Completion protocol needs no separate row, mark or footer.
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_2b7e91c04d5a', { pane: m.workspace.focused() }))`);
      await sleep(1000);
      const quiet = await p.eval(`(() => {
        const pane = document.querySelector('.pane.focused');
        const mark = [...pane.querySelectorAll('.msg-assistant')].some((e) => e.textContent.trim() === '✓');
        return { rows: pane.querySelectorAll('.harness').length, chips: pane.querySelectorAll('.turn-check').length, mark,
          steps: [...pane.querySelectorAll('.steps-detail, .tool-name')].some((e) => /task/i.test(e.textContent)) };
      })()`);
      check(quiet.rows === 0 && quiet.chips === 0 && !quiet.mark && !quiet.steps, `${label}-${theme}: completion protocol leaves no rows, marks or redundant footer`, quiet);
      await p.shot(`${SHOTS}/extras-quiet-check-${label}-${theme}.png`);
      // harness restarted note
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_a6c3f0e82b19', { pane: m.workspace.focused() }))`);
      await sleep(1000);
      await unfold(p);
      const went = await p.eval(`[...document.querySelectorAll('.pane.focused .harness')].map((e) => e.textContent)`);
      check(went.join('|') === 'The server restarted, the work went on' && !await p.eval(`/Harness|unattended|tool calls/.test(document.querySelector('.pane.focused .transcript').innerText)`), `${label}-${theme}: after a restart the person reads that the work went on, not what the agent was told`, went);
      await p.shot(`${SHOTS}/extras-restarted-${label}-${theme}.png`);
      // web search keys
      await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('search'))`);
      // The settings tab and its backup search keys load on demand.
      await p.waitFor(`[...document.querySelectorAll('.settings-body .disclosure')].some((b) => b.textContent.trim() === 'Search service keys')`);
      await p.clickText('.settings-body .disclosure', 'Search service keys');
      await p.waitFor(`document.querySelector('input[aria-label="Brave Search API key"]')`);
      await p.eval(`document.querySelector('.search-key')?.scrollIntoView({ block: 'center' })`);
      await p.shot(`${SHOTS}/extras-search-keys-${label}-${theme}.png`);
      if (theme === "dark") {
        await p.click(`input[aria-label="Brave Search API key"]`);
        await p.type("BSA-test-key-123");
        await p.clickText(".search-key button", "Save");
        await sleep(700);
        const st = await p.eval(`({ value: document.querySelector('input[aria-label="Brave Search API key"]').value, saved: document.querySelector('.search-key .search-key-state.on')?.textContent ?? null, page: document.body.innerText.includes('BSA-test-key-123') })`);
        check(st.value === "" && /Saved/.test(st.saved ?? "") && !st.page, `${label}: a key is saved write-only (field cleared, never shown)`, st);
        const c = await wsClient("keys");
        const info = (await c.rpc("get_web_search")).result;
        check(JSON.stringify(info.keys) === JSON.stringify(["brave"]), `${label}: the server has the Brave key`, info.keys);
        await p.shot(`${SHOTS}/extras-search-keys-saved-${label}-${theme}.png`);
        await p.clickText(".search-key button", "Remove");
        await sleep(700);
        const info2 = (await c.rpc("get_web_search")).result;
        check(info2.keys.length === 0, `${label}: Remove clears it (empty key)`);
        c.close();
      }
      console.log(label, theme, "errors", p.errors);
      await p.close();
    }
  }
  finish();
});
