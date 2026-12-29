// A brand-new installation, with no credentials and no reachable local AI.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

run(async () => {
  for (const [tag, w, h, mobile] of [['desktop', 1440, 900, false], ['cover', 344, 882, true], ['fold', 884, 1104, true]]) {
    for (const theme of ['dark', 'light']) {
      await mock('/__mock/reset?fresh=1&unconfigured=1');
      const p = await device();
      await p.viewport(w, h, mobile, 1);
      await signIn(p, `Fresh ${tag} ${theme}`);
      await p.theme(theme);
      await p.waitFor(`document.querySelector('.setup-wizard .ai-chatgpt')`, 8000);
      await sleep(1600); // let the empty local discovery finish
      const prefix = `${tag} ${theme}`;
      check(await p.eval(`document.querySelector('#setup-title')?.textContent.trim() === 'Connect an AI'`), `${prefix}: clean install asks for an AI first`);
      const offered = () => p.eval(`[...document.querySelectorAll('.ai-way button')].some(b => b.textContent.trim() === 'Use')`);
      check(await p.eval(`document.querySelector('.ai-chatgpt button')?.textContent.trim() === 'Sign in'`) && !(await offered()), `${prefix}: preset is not presented as ready`);
      await p.click('.ai-address button');
      await p.waitFor(`/Type an address/.test(document.querySelector('#ai-own-says')?.textContent)`, 4000).catch(() => {});
      check(await p.eval(`!!document.querySelector('.setup-wizard') && /Type an address like/.test(document.querySelector('#ai-own-says')?.textContent)`), `${prefix}: nothing goes on without an AI; it says what to type`);
      check(await p.eval(`!/gpt-6-astra/i.test(document.querySelector('.setup-wizard').textContent)`), `${prefix}: signed-out preset is not offered as a usable default`);
      check(await p.eval(`__mod('lib/store.ts').then(m => m.defaultModel() === null)`), `${prefix}: no default without credentials`);
      // An older server can still send a stale default. Do not show it ready.
      await p.eval(`__mod('lib/store.ts').then(m => m.setState('server', 'default_model', {provider:'openai-codex',model:'gpt-6-astra'}))`);
      check(await p.eval(`__mod('lib/store.ts').then(m => m.defaultModel() === null)`), `${prefix}: stale server default also needs sign-in`);
      check(!(await offered()) && await p.eval(`!!document.querySelector('.setup-wizard')`), `${prefix}: stale preset is not offered as connected`);
      check(await p.eval(`(() => { const c=document.querySelector('.setup-wizard .onb-card'); const r=c.getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth+1 && c.scrollWidth <= c.clientWidth+1; })()`), `${prefix}: setup fits the screen`);
      await p.shot(`${SHOTS}/fresh-install-${tag}-${theme}.png`);
      await p.click('.setup-later');
      await p.waitFor(`!document.querySelector('.setup-wizard')`, 4000);
      await p.eval(`__mod('lib/workspace.ts').then(m => m.newChat({beside: true}))`);
      await sleep(500);
      const direct = await p.eval(`(() => { const b=[...document.querySelectorAll('.pane.focused .model-chip, .pane.focused .model-sub')].find(e=>e.offsetParent); b?.click(); return !!b; })()`);
      if (!direct) {
        await p.click('.pane.focused .title-menu');
        await p.waitFor(`document.querySelector('.tile-opts .opt-model')`, 5000);
        await p.click('.tile-opts .opt-model');
      }
      // The list loads on first use: wait for it, not its placeholder.
      await p.waitFor(`document.querySelector('.model-menu') && !document.querySelector('.model-menu')?.textContent.includes('Loading models')`, 4000);
      check(await p.eval(`[...document.querySelectorAll('.model-menu .model-item')].every(b => b.disabled) && !document.querySelector('.model-menu .model-item.selected')`), `${prefix}: picker cannot select a signed-out model`);
      check(await p.eval(`[...document.querySelectorAll('.model-menu button .menu-label')].some(e=>e.textContent.trim()==='Models & accounts…')`), `${prefix}: picker leads to the models and accounts`);
      await p.shot(`${SHOTS}/fresh-picker-${tag}-${theme}.png`);
      await p.rested(); // on a phone the sheet before this one was in the same place
      await p.clickText('.model-menu .menu-empty .btn', 'Connect an AI');
      await p.waitFor(`document.querySelector('.setup-wizard') && !document.querySelector('.model-menu')`, 5000).catch(() => {});
      await sleep(400);
      check(await p.eval(`document.querySelector('#setup-title')?.textContent.trim() === 'Connect an AI' && !document.querySelector('.model-menu')`), `${prefix}: picker opens the screen that connects one`);
      check(p.errors.length === 0, `${prefix}: no page errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
