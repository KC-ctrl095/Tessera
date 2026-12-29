// The same details, one step deeper, on a phone and a desktop.
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const ref = 'gpt-6.2-astra';
const after = process.env.M1_BEFORE !== '1';
const selector = '.model-item.selected';
const rpc = (p, method, params) => p.eval(`__mod('lib/store.ts').then(s => s.call(${JSON.stringify({method, params})}))`);
const settings = (p, name) => p.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen?.(false); u.openSettings('${name}'); })`);

run(async () => {
  for (const w of [412, 1440]) {
    await mock('/__mock/reset');
    const p = await device();
    await p.viewport(w, 915, w === 412, w === 412 ? 2 : 1);
    await signIn(p, `Model facts ${w}`);
    await p.theme('dark');
    await rpc(p, 'complete_oauth', {provider:'openai-codex', input:'fixture-code'});
    // Replace the mock account's inventory with a fixture supplied by discovery.
    await rpc(p, 'mock_model_inventory', {provider:'openai-codex', models:[{id:ref}], expire:true});
    await p.eval(`__mod('lib/store.ts').then(s => s.refreshProviders(true))`);
    await rpc(p, 'set_model_role', {role:'default', model:`openai-codex/${ref}`});
    await settings(p, 'models');
    await p.waitFor(`document.querySelector('[data-role="default"] .role-pick')`);
    await p.eval(`document.querySelector('[data-role="default"] .role-pick').click()`);
    await p.waitFor(`document.querySelector('${selector}')`);
    await sleep(350);
    if (after) {
      await p.click(`${selector} + .model-fact-toggle`);
      const context = await p.eval(`document.querySelector('.model-menu-facts').innerText`);
      check(/Context window · 131k · From the provider, checked/.test(context), `${w}: menu context and its provider source are visible after opening Details`, context);
    }
    await p.shot(`${SHOTS}/menu-${w}-dark.png`);
    await p.key('Escape', 'Escape', 0, 27);
    await p.eval(`[...document.querySelectorAll('.provider-actions button')].find(b => b.textContent.includes('1 model') && b.closest('.provider')?.textContent.includes('ChatGPT'))?.click()`);
    const card = `[...document.querySelectorAll('.model-list li')].find(e => e.querySelector('.mono')?.textContent === '${ref}')`;
    await p.waitFor(card);
    await p.eval(`${card}.scrollIntoView({block:'center'})`);
    if (after) {
      await p.eval(`(() => { const d = ${card}.querySelector('details'); d.open = true; d.scrollIntoView({block:'center'}); })()`);
      await p.waitFor(`${card}.innerText.includes('From the public price list')`);
      check(true, `${w}: settings shows public prices and provider facts`);
    }
    await p.shot(`${SHOTS}/settings-${w}-dark.png`);
    if (after) {
      await rpc(p, 'set_model_price', {provider:'openai-codex', model:ref, price:{input:9, output:45}});
      await p.waitFor(`${card}.innerText.includes('Set by you')`);
      await p.eval(`${card}.querySelector('.usage-price-form button[type=button]').click()`);
      await p.waitFor(`!${card}.innerText.includes('Set by you')`);
      check(true, `${w}: automatic price returns without reopening the card`);
    }
    const r = await fetch(`${MOCK}/__mock/usage-row`, { method:'POST', body:JSON.stringify({ts:Date.now()-1000, provider:'openai-codex', model:ref, input:10_000, output:1000}) });
    if (!r.ok) throw new Error(`Cannot add fixture usage: ${r.status}`);
    await settings(p, 'usage');
    const rate = '.usage-model-rate';
    await p.waitFor(`[...document.querySelectorAll('${rate}')].some(e => e.textContent.includes('$8 in'))`);
    const rateExpr = `[...document.querySelectorAll('${rate}')].find(e => e.textContent.includes('$8 in'))`;
    await p.eval(`${rateExpr}.id = 'fixture-rate'`);
    if (after) {
      await p.click('#fixture-rate');
      const source = await p.eval(`${rateExpr}.closest('details[open]')?.innerText ?? ''`);
      check(/From the public price list, checked \d/.test(source), `${w}: Usage names the public source and date`, source);
    }
    await p.shot(`${SHOTS}/usage-${w}-dark.png`);
    check(!p.errors.length, `${w}: no browser errors`, p.errors);
    await p.close();
  }
  finish();
});
