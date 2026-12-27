// Settings → Skills lists skills by where they live and deletes them
// (with a confirm). Desktop and phone, dark and light.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

run(async () => {
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 375, 812, true]]) {
    for (const theme of ["dark", "light"]) {
      await mock("/__mock/reset");
      const ws = await wsClient("skills script");
      const serverSkills = async () => (await ws.rpc("list_skills", { cwd: null })).result.map((s) => s.name);
      const first = label === "desktop" && theme === "dark";
      const p = await device();
      await p.viewport(w, h, mobile, mobile ? 2 : 1);
      await signIn(p, `Skills ${label}`);
      await p.theme(theme);
      await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('skills'))`);
      await p.waitFor(`document.querySelector('.skill-list')`, 8000);
      await sleep(300);
      const dialog = () => p.eval(`document.querySelector('.dialog-body') ? { title: [...document.querySelectorAll('.modal h2')].pop()?.textContent ?? '', body: document.querySelector('.dialog-text')?.textContent ?? '', danger: !!document.querySelector('.dialog-actions .btn-danger') } : null`);
      const answer = async (ok) => {
        await p.click(ok ? ".dialog-actions button[type=submit]" : ".dialog-actions .btn:not([type=submit])");
        await sleep(500);
      };
      const cards = () => p.eval(`[...document.querySelectorAll('.skill[data-skill]')].map(c => c.dataset.skill)`);
      const groups = () => p.eval(`[...document.querySelectorAll('.skill-group')].map(g => g.querySelector('h3').textContent + '|' + g.querySelector('.skill-group-head span').textContent.split(' · ')[0])`);
      const pressDelete = async (name) => {
        const row = `.skill[data-skill="${name}"]`;
        if (await p.eval(`document.querySelector(${JSON.stringify(row + " .setting-disclose")}).getAttribute("aria-expanded") === "false"`)) await p.click(`${row} .setting-disclose`);
        await p.click(`${row} button[aria-label="Remove ${name}"]`);
        await sleep(350);
      };

      // The listing: grouped by where the skills live, counted, with folder and age.
      const g = await groups();
      check(JSON.stringify(g) === JSON.stringify(["Saved on this server|3 skills", "Project folder|1 skill", "Other folders|2 skills"]), `${label} ${theme}: skills are grouped by where they live`, g);
      const all = await cards();
      check(all.length === 6, `${label} ${theme}: six skills listed`, all);
      const row = await p.eval(`(() => { const c = document.querySelector('.skill[data-skill="rust-release"]'); return { desc: c.querySelector('.skill-desc').textContent, text: c.textContent, details: c.querySelector('button').getAttribute('aria-expanded'), buttons: c.querySelectorAll('button').length }; })()`);
      check(/Cut a release/.test(row.desc) && row.details === "false" && row.buttons === 1, `${label} ${theme}: the row shows what it does and only a folded Details action`, row);
      check(!/SKILL\.md|\.config\/|changed/i.test(row.text), `${label} ${theme}: no raw path or age on the first view`, row.text);
      if (mobile) {
        const over = await p.eval(`({ page: document.documentElement.scrollWidth - innerWidth, card: Math.max(...[...document.querySelectorAll('.skill')].map(c => c.scrollWidth - c.clientWidth)) })`);
        check(over.page <= 0 && over.card <= 0, `${label} ${theme}: long skill names wrap, nothing scrolls sideways`, over);
      }
      await p.shot(`${SHOTS}/skills-list-${label}-${theme}.png`);

      if (!first) {
        ws.close();
        await p.close();
        continue;
      }

      // What a skill says can be read before deciding: its steps as they read, the file itself one step deeper.
      const release = '.skill[data-skill="rust-release"]';
      await p.click(`${release} .setting-disclose`);
      await p.waitFor(`document.querySelector('${release} .skill-steps li')`, 8000);
      const steps = await p.eval(`document.querySelector('${release} .skill-steps').innerText`);
      check(/Check the working tree/.test(steps) && !/name: rust-release|^---/m.test(steps) && await p.eval(`document.querySelector('${release} .skill-where').textContent === "Changed " + new Date(Date.now() - 3 * 864e5).toLocaleDateString(undefined, { weekday: "short" }) && document.querySelectorAll('${release} button:is(.danger-text, .btn-danger)').length === 1 && !document.querySelector('${release} .skill-body')`), "Details shows the skill's steps, without the lines only the program reads", steps);
      await p.shot(`${SHOTS}/skills-view-${label}-${theme}.png`);
      await p.click(`${release} .skill-file`);
      const body = await p.eval(`document.querySelector('${release} .skill-body')?.textContent`);
      check(/name: rust-release/.test(body) && /1\. Check the working tree/.test(body), "View file shows the file as it is", body);
      await p.click(`${release} .setting-disclose`);
      check(!(await p.eval(`!!document.querySelector('${release} .skill-body, ${release} .skill-steps')`)), "Details again puts it away");

      // Cancel keeps it.
      await pressDelete("commit-message");
      let d = await dialog();
      check(!!d && d.danger && /Remove .commit-message.\?/.test(d.title), "deleting asks first, as a dangerous choice", d);
      check(/deletes the skill’s folder from the server\./.test(d?.body ?? "") && /can’t be undone/.test(d?.body ?? "") && !/any other app|\.config\//.test(d?.body ?? ""), "the confirm names what is deleted and says it can’t be undone without exposing a path", d);
      await p.shot(`${SHOTS}/skills-confirm-${label}-${theme}.png`);
      await answer(false);
      check((await cards()).includes("commit-message") && (await serverSkills()).includes("commit-message"), "Cancel: the skill stays, here and on the server");

      // Confirm deletes it.
      await pressDelete("commit-message");
      await answer(true);
      await p.waitFor(`!document.querySelector('.skill[data-skill="commit-message"]')`, 4000);
      check(!(await serverSkills()).includes("commit-message"), "confirmed: the server no longer has it");
      check((await groups())[0] === "Saved on this server|2 skills", "the group count follows", await groups());
      check(await p.eval(`!![...document.querySelectorAll('.toast')].find(t => /Removed commit-message/.test(t.textContent))`), "a toast says it was deleted");

      // Another tool's folder says so.
      await pressDelete("pdf");
      d = await dialog();
      check(/any other app using that folder/.test(d?.body ?? "") && !/\.claude\//.test(d?.body ?? ""), "a skill from another tool's folder says it is removed there too", d);
      await answer(true);
      await p.waitFor(`!document.querySelector('.skill[data-skill="pdf"]')`, 4000);

      // Already gone on the server: an error, and the list catches up.
      await ws.rpc("delete_skill", { name: "tessera-proto", cwd: null });
      await pressDelete("tessera-proto");
      await answer(true);
      await sleep(700);
      check(await p.eval(`!![...document.querySelectorAll('.toast-error')].length`), "deleting what is already gone shows an error");
      check(!(await cards()).includes("tessera-proto"), "and the list drops it", await cards());
      check(!(await groups()).some((x) => x.startsWith("Project folder")), "an empty group disappears", await groups());

      // Delete the rest: the empty state.
      for (const name of await cards()) {
        await pressDelete(name);
        await answer(true);
        await p.waitFor(`!document.querySelector('.skill[data-skill="${name}"]')`, 4000);
      }
      check(await p.eval(`/^None yet\\./.test(document.querySelector('.skill-none')?.textContent ?? '') && document.querySelector('#set-skills .shelf-count').textContent === 'None'`), "with none left it says so, and so does the count beside its name");
      check((await serverSkills()).length === 0, "and the server has none");
      await p.shot(`${SHOTS}/skills-empty-${label}-${theme}.png`);
      // Memory edits still save just the selected shelf while Skills stays on the same page.
      const personal = '.profile-shelf[data-shelf="personal"]';
      const editEntries = `[...document.querySelectorAll(${JSON.stringify(`${personal} button`)})].find(e => e.textContent.trim() === 'Edit as text')`;
      await p.click(`${personal} .disclosure`);
      await p.eval(`${editEntries}.click()`);
      await p.waitFor(`document.querySelector(${JSON.stringify(`.ux-know-editor textarea`)})`);
      const initial = (await ws.rpc('get_memory')).result;
      const entry = 'Learning to play piano.';
      await p.eval(`(() => { const t = document.querySelector(${JSON.stringify(`.ux-know-editor textarea`)}); t.value = ${JSON.stringify(entry)}; t.dispatchEvent(new Event('input', {bubbles:true})); })()`);
      await p.eval(`document.querySelector(${JSON.stringify(`.ux-know-editor .btn-primary`)}).click()`);
      await p.waitFor(`document.querySelector(${JSON.stringify(`${personal} li .kept-text`)})?.textContent === ${JSON.stringify(entry)}`);
      const saved = (await ws.rpc('get_memory')).result;
      check(saved.personal === entry && saved.user === initial.user && saved.memory === initial.memory, 'saving Personal leaves shared profile and work memory intact');
      check(await p.eval(`!document.querySelector('.ux-know-editor') && !!document.querySelector('#set-skills[aria-expanded="true"]')`), 'saving closes the editor and keeps Skills open');

      console.log(label, theme, "errors", p.errors);
      ws.close();
      await p.close();
    }
  }
  finish();
});
