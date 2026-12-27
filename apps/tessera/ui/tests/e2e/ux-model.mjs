import { SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';
import { inView, settle } from './usage-cols.mjs';

const q = JSON.stringify;
const el = s => `document.querySelector(${q(s)})`;
const rpc = (p, method, params) => p.eval(`__mod('lib/store.ts').then(m => m.call(${q({ method, params })}))`);
const settings = (p, tab) => p.eval(`__mod('lib/ui.ts').then(m => ${tab ? `m.openSettings(${q(tab)})` : 'm.setSettingsTab(null)'})`);
const capture = async (p, screen, tag, selector) => {
  if (selector) await p.eval(`${el(selector)}.scrollIntoView({block:'center',behavior:'instant'})`);
  await sleep(250);
  await p.shot(`${SHOTS}/${screen}-${tag}.png`);
};
const sid = 'ses_7d3a91e5c4b2';
async function menu(p) {
  const direct = await p.eval(`(() => { const b = [...document.querySelectorAll('.pane.focused .model-chip, .pane.focused .model-sub')].find(e => e.offsetParent); b?.click(); return !!b; })()`);
  if (!direct) {
    await p.click('.pane.focused .title-menu');
    await p.waitFor(el('.tile-opts .opt-model'));
    await p.click('.tile-opts .opt-model');
  }
  await p.waitFor(el('.pop-model .model-menu'));
}

run(async () => {
  for (const [w,h] of [[344,882],[412,915],[840,920],[1440,900]]) for (const theme of ['dark','light']) {
    const tag = `${w}-${theme}`;
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    try {
      await p.viewport(w,h,w < 1000,w < 1000 ? 2 : 1);
      await signIn(p, `Model menus ${tag}`);
      await p.theme(theme);
      await rpc(p, 'complete_oauth', {provider:'openai-codex',input:'fixture-code'});
      const ref = {provider:'openai-codex',model:'gpt-6.2-astra'};
      await rpc(p, 'mock_model_inventory', {provider:ref.provider, models:[{id:ref.model}], expire:true});
      await p.eval(`__mod('lib/store.ts').then(m => m.refreshProviders(true))`);
      await rpc(p, 'mock_plan_limits', {provider:ref.provider, limits:[{window:'weekly',label:'Weekly limit',used_percent:33,resets_at:Date.now()+3600000,updated_at:Date.now()}]});
      await mock('/__mock/provider-offline?id=local');
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${q(sid)}, {pane:m.workspace.focused()}))`);
      await p.waitFor(el('.pane.focused .pane-head'));
      await menu(p);
      await p.waitFor(el('.ux-model-menu .model-item.selected'));
      await capture(p,'chat-menu',tag);
      check(await p.eval(`${el('.model-menu-scope')}.textContent === 'This chat' && !!${el('.model-menu .menu-search input')} && !${el('.model-catalog')} && !!${el('.model-group .model-item.selected')} && document.querySelectorAll('.model-item.selected').length === 1`), `${tag}: search and grouped providers open with just this chat’s model selected`);
      check(await p.eval(`${el('.model-effort-note')}.textContent.includes('starting level for new chats on this model')`), `${tag}: effort discloses that it persists before picking`);
      const scale = await p.eval(`(() => {
        const buttons = [...document.querySelectorAll('.think-chip')], touch = matchMedia('(pointer: coarse)').matches;
        const track = document.querySelector('.think-chips').getBoundingClientRect(), last = buttons.at(-1).getBoundingClientRect();
        return { n: buttons.length, rows: new Set(buttons.map(b => b.offsetTop)).size, clipped: buttons.filter(b => b.scrollWidth > b.clientWidth + 1).map(b => b.textContent),
          small: touch ? buttons.filter(b => b.offsetHeight < 44 || b.offsetWidth < 40).map(b => b.textContent) : [], inside: last.right <= track.right + .5 };
      })()`);
      check(scale.n === 6 && scale.rows === 1 && !scale.clipped.length && !scale.small.length && scale.inside, `${tag}: six thinking levels read as one line from Off to Max, none clipped`, scale);
      const frame = await p.eval(`(() => {
        const r = e => e.getBoundingClientRect(), pop = r(document.querySelector('.pop-model')), foot = r(document.querySelector('.pop-model .menu-foot')), tile = r(document.querySelector('.pane.focused'));
        const sheet = document.querySelector('.pop-model').classList.contains('as-sheet');
        return { sheet, pop: [pop.left, pop.top, pop.right, pop.bottom].map(Math.round), tile: [tile.left, tile.right].map(Math.round), foot: Math.round(foot.bottom), view: [innerWidth, innerHeight],
          footSeen: foot.bottom <= pop.bottom + .5 && foot.bottom <= innerHeight + .5, inTile: sheet || (pop.left >= tile.left - .5 && pop.right <= tile.right + .5),
          oneScroller: document.querySelector('.pop-model').scrollHeight <= document.querySelector('.pop-model').clientHeight + 1 };
      })()`);
      check(frame.footSeen && frame.inTile && frame.oneScroller, `${tag}: the menu stays in its tile with its last line in sight, and only the list scrolls`, frame);
      const picked = await p.eval(`(() => {
        const b = [...document.querySelectorAll('.think-chip')].find(b => b.textContent.trim() === 'High');
        b.click(); return b.textContent.trim();
      })()`);
      await p.waitFor(`${el('.think-chip.on')}?.textContent.trim() === ${q(picked)}`);
      const next = await rpc(p,'create_session',{model:{provider:'anthropic',model:'claude-sonnet-5-5'}});
      check(next.thinking === 'high', `${tag}: a later chat on the same account and model starts at High`, next.thinking);
      await p.waitFor(el('.model-group-off'));
      await capture(p,'model-catalog',tag);
      check(await p.eval(`(() => {
        const item = document.querySelector('.model-item.selected'), info = item.nextElementSibling;
        const row = item.getBoundingClientRect(), hit = info.getBoundingClientRect(), icon = info.querySelector('svg').getBoundingClientRect();
        const height = matchMedia('(pointer: fine)').matches ? 32 : 44;
        return hit.width >= 44 && hit.height === height && row.height === height && hit.left >= row.right
          && Math.abs(icon.left + icon.width/2 - (hit.left + hit.width/2)) < 1
          && item.contains(document.elementFromPoint(row.right-1,row.top+row.height/2))
          && info.contains(document.elementFromPoint(hit.left+1,hit.top+hit.height/2));
      })()`), `${tag}: compact mouse rows and full touch rows keep a separate 44px Details column`);
      check(await p.eval(`Array.from(document.querySelectorAll('.model-item.offline')).length === 2 && [...document.querySelectorAll('.model-item.offline')].every(b => b.disabled && b.textContent.includes("isn't answering"))`), `${tag}: offline models remain explained and disabled for this chat`);
      check(await p.eval(`!Array.from(document.querySelectorAll('.model-item.offline')).some(b => b.querySelector('[aria-label="Fast mode available"]')) && !!document.querySelector('.model-item [aria-label="Fast mode available"]')`), `${tag}: fast bolt follows server capability`);
      await p.key('Escape','Escape',0,27);
      await settings(p,'models');
      await p.waitFor(el('.models-connected .provider-actions'));
      await capture(p,'models',tag);
      check(await p.eval(`getComputedStyle(${el('.models-connected .provider')}).boxShadow === 'none'`), `${tag}: accounts remain flat when the model menu loads before Settings`);
      check(await p.eval(`${el('#new-chat-model')}.textContent.includes('Chats you already have keep theirs')`), `${tag}: default picker explicitly leaves existing regular chats alone`);
      await p.clickText('.ux-model-settings .disclosure','Starting thinking levels');
      check(await p.eval(`${el('#remembered-thinking')}.parentElement.textContent.includes('High')`), `${tag}: Settings shows the saved level`);
      const detail = `[...document.querySelectorAll('.provider-actions button[aria-expanded]')].find(b => b.closest('.provider').querySelector('.provider-name').textContent.includes('ChatGPT'))`;
      await p.eval(`${detail}.click()`);
      await p.waitFor(el('.model-facts'));
      await p.eval(`${el('.model-facts')}.open = true`);
      await capture(p,'model-price',tag,'.model-facts');
      check(await p.eval(`${el('.model-facts')}.innerText.includes('From the public price list')`), `${tag}: reported default price has a source`);
      check(await p.eval(`(() => {
        const facts = document.querySelector('.model-facts'), form = facts.querySelector('form');
        const [a,b,save] = [...form.querySelectorAll('input,button[type=submit]')].map(e => e.getBoundingClientRect());
        return facts.innerText.includes('Context window · 131k · From the provider') && !facts.innerText.includes('Unknown · Unknown')
          && facts.innerText.includes('This changes estimates, not your bill.') && !form.innerText.includes(${q(ref.model)})
          && [...form.querySelectorAll('label')].map(l => l.innerText.trim()).join() === 'Input ($),Output ($)'
          && a.top === b.top && b.left >= a.right+8 && (save.top >= b.bottom+8 || save.left >= b.right+8)
          && form.scrollWidth <= form.clientWidth+1 && (innerWidth >= 1000 || Math.min(a.height,b.height,save.height) >= 44);
      })()`), `${tag}: direct Models entry shows sourced facts and a labeled, spaced estimate editor before Usage`);
      await p.eval(`(() => { const inputs = document.querySelectorAll('.model-facts .usage-price-form input'); for (const [i, v] of ['9','45'].entries()) {inputs[i].value=v;inputs[i].dispatchEvent(new Event('input',{bubbles:true}));} })()`);
      await p.eval(`${el('.model-facts button[type=submit]')}.click()`);
      await p.waitFor(`${el('.model-facts')}.innerText.includes('Set by you')`);
      await p.eval(`${el('.model-facts .usage-price-form button[type=button]')}.click()`);
      await p.waitFor(`${el('.model-facts')}.innerText.includes('From the public price list') && !${el('.model-facts')}.innerText.includes('Set by you')`);
      check(true, `${tag}: manual rate writes and can be cleared back to automatic`);
      await p.click('#new-chat-model .role-pick');
      await p.waitFor(`${el('.ux-model-menu .model-menu-scope')}?.textContent === 'New chats'`);
      check(await p.eval(`!!${el('.ux-model-menu .menu-search input')} && !!${el('.ux-model-menu .model-group')} && !${el('.ux-model-menu .model-fast')}`), `${tag}: defaults open directly to grouped search without a Fast switch`);
      await p.eval(`[...document.querySelectorAll('.ux-model-menu .model-item')].find(b => b.textContent.includes(${q(ref.model)})).click()`);
      await p.waitFor(`${el('#new-chat-model .role-pick-main')}?.textContent.includes(${q(ref.model)})`);
      await p.waitFor(`!${el('.pop-model')}`);
      await p.click('#new-chat-model .role-pick');
      await p.waitFor(`${el('.ux-model-menu .model-item.selected')}?.textContent.includes(${q(ref.model)})`);
      check(await p.eval(`!${el('.ux-model-menu .model-fast')}`), `${tag}: even a Fast-capable default has no chat switch`);
      await p.key('Escape','Escape',0,27);
      check((await rpc(p, 'get_session',{session_id:sid})).info.model.model === 'claude-sonnet-5-5', `${tag}: changing the default leaves this chat alone`);
      await mock('/__mock/usage-row',{ts:Date.now()-1000,provider:'openrouter',model:'fixture-unknown',input:2000,output:200});
      await settings(p,'usage');
      await p.waitFor(el('.usage-table-models'));
      await p.waitFor(`![...document.querySelectorAll('.toast-msg')].some(e => /Price saved|Your price cleared/.test(e.textContent))`);
      await capture(p,'usage',tag);
      const bars = await p.eval(`(() => {
        const bar = document.querySelector('.usage-bar'), mid = e => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; };
        const pricing = document.querySelector('.usage-prices-bar .usage-pricing').getBoundingClientRect(), totals = document.querySelector('.usage-kpis').getBoundingClientRect();
        return { inLine: Math.abs(mid(bar.querySelector('.icon-btn')) - mid(bar.querySelector('.usage-ranges'))), over: totals.top - pricing.bottom,
          small: innerWidth >= 1000 ? [] : [...bar.querySelectorAll('button')].filter(b => b.offsetWidth < 44 || b.offsetHeight < 44).map(b => [b.textContent.trim() || b.getAttribute('aria-label'), b.offsetWidth, b.offsetHeight]) };
      })()`);
      check(bars.inLine < 1 && bars.over >= 0 && bars.over < 40 && !bars.small.length, `${tag}: Refresh stays with the time ranges, pricing sits over the totals, and every range is a full touch target`, bars);
      await capture(p,'usage-by-model',tag,'.usage-table-models');
      check(await p.eval(`(${el('.usage-kpis')}.compareDocumentPosition(${el('.usage-table-models')}) & 4) && [...document.querySelectorAll('.usage-table-models tr')].find(r => r.textContent.includes('fixture-unknown')).lastElementChild.textContent.trim() === 'Unknown'`), `${tag}: totals come before rows, and unknown isn't $0`);
      for (const [label, days] of [['1W',7],['All',null],['1D',24],['1M',30]]) {
        await p.clickText('.usage-ranges button',label);
        await settle(p);
        const columns = (await inView(p)).length;
        check(days == null ? columns > 0 : columns === days, `${tag}: ${label} has the right columns`, columns);
      }
      await p.clickText('.usage-pricing button','Subscription');
      await p.waitFor(el('.usage-sub'));
      await capture(p,'plan-limits',tag,'.usage-sub');
      check(await p.eval(`${el('.usage-sub')}.innerText.includes('Limits set by this plan') && ${el('.usage-sub')}.innerText.includes('Resets in')`), `${tag}: the plan owns the limit and the reset is shown`);
      check(await p.eval(`${el('.settings-body')}.scrollWidth <= ${el('.settings-body')}.clientWidth + 1`), `${tag}: Usage does not scroll sideways`);
      const second = await rpc(p,'add_account',{kind:'openai_codex',name:'Work'});
      await settings(p,'models');
      await p.waitFor(el('#switch-accounts-at-limit'));
      check(await p.eval(`${el('#switch-accounts-at-limit')}.innerText.includes('work account to a personal one') && [...document.querySelectorAll('.provider')].some(p => p.textContent.includes('Work') && p.textContent.includes('Not signed in') && p.querySelector('.btn-primary'))`), `${tag}: second account names the missing sign-in and cross-account effect`);
      // The AI of the model for new chats goes, others are still there.
      const forNew = () => p.eval(`[...document.querySelectorAll('.role-row[data-role="default"] .role-pick-text span')].map(e => e.textContent)`);
      const its = await p.eval(`__mod('lib/store.ts').then(m => m.state.server.default_model.provider)`), was = await forNew();
      for (const id of [second.id,'openai-codex','anthropic','local','openrouter','claude-code']) {
        const has = await p.eval(`__mod('lib/store.ts').then(m => m.state.providers.some(p => p.id === ${q(id)}))`);
        if (has) await rpc(p,'remove_provider',{id});
        if (id !== its) continue;
        await p.waitFor(`__mod('lib/store.ts').then(m => !m.state.providers.some(p => p.id === ${q(its)}))`);
        await sleep(300);
        const now = await forNew();
        check(was.length === 2 && now.join() === 'None yet', `${tag}: with its AI removed there is no model for new chats yet`, { was, now });
        await capture(p,'model-removed',tag,'.default-model');
      }
      await p.waitFor(`document.querySelectorAll('.models-connected .provider').length === 0`);
      check(await p.eval(`${el('.models-none')}.textContent.includes('Nothing is ready') && document.querySelectorAll('.model-connect-label').length === 3`), `${tag}: no account shows the three ways to connect`);
      check(!p.errors.length, `${tag}: no browser errors`, p.errors);
    } finally { await p.close(); }
  }
  // A folded-out phone with two tiles: each is about as wide as a phone, and the menu belongs to one of them.
  for (const theme of ['dark','light']) for (const levels of [6, 8]) {
    const tag = `fold-${levels}-${theme}`;
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    try {
      await p.viewport(693,769,true,2.625);
      await signIn(p, `Model menus ${tag}`);
      await p.theme(theme);
      await rpc(p, 'complete_oauth', {provider:'openai-codex',input:'fixture-code'});
      await p.eval(`__mod('lib/store.ts').then(m => m.refreshProviders(true))`);
      await p.eval(`__mod('lib/workspace.ts').then(async m => { const first = m.workspace.focused(); await m.openSession(${q(sid)}, {pane:first}); m.newChat({beside: true}); m.focusPane(first); })`);
      await p.waitFor(`document.querySelectorAll('.pane').length === 2 && !!${el('.pane.focused .msg-user')}`);
      await sleep(600);
      await menu(p);
      await p.waitFor(el('.pop-model .think-chip'));
      if (levels === 8) await p.eval(`(() => { const row = document.querySelector('.pop-model .think-chips'); for (const t of ['Minimal','Auto']) { const b = row.firstElementChild.cloneNode(true); b.textContent = t; b.classList.remove('on'); b.setAttribute('aria-checked','false'); row.prepend(b); } })()`);
      await sleep(350);
      await capture(p,'fold-menu',`${levels}-${theme}`);
      const g = await p.eval(`(() => {
        const r = e => e.getBoundingClientRect(), pop = r(document.querySelector('.pop-model')), tile = r(document.querySelector('.pane.focused')), foot = r(document.querySelector('.pop-model .menu-foot'));
        const buttons = [...document.querySelectorAll('.pop-model .think-chip')], tops = buttons.map(b => Math.round(r(b).top));
        const rows = [...new Set(tops)].map(t => tops.filter(x => x === t).length);
        return { pop: [pop.left, pop.right, pop.bottom].map(Math.round), tile: [tile.left, tile.right].map(Math.round), rows, foot: Math.round(foot.bottom), view: innerHeight,
          inTile: pop.left >= tile.left - .5 && pop.right <= tile.right + .5, footSeen: foot.bottom <= pop.bottom + .5 && pop.bottom <= innerHeight,
          clipped: buttons.filter(b => b.scrollWidth > b.clientWidth + 1).map(b => b.textContent), small: buttons.filter(b => b.offsetHeight < 44 || b.offsetWidth < 40).map(b => b.textContent),
          sideways: document.querySelector('.pop-model .model-menu').scrollWidth - document.querySelector('.pop-model .model-menu').clientWidth };
      })()`);
      check(g.inTile && g.footSeen && g.sideways <= 1, `${tag}: the menu stays inside its own tile, last line in sight`, g);
      check(!g.clipped.length && !g.small.length && (levels === 6 ? g.rows.length === 1 : g.rows.length === 2 && g.rows[0] === g.rows[1]), `${tag}: ${levels === 6 ? 'six levels on one line' : 'eight levels in two even rows'}, each a finger tall, none clipped`, g);
      check(!p.errors.length, `${tag}: no browser errors`, p.errors);
    } finally { await p.close(); }
  }
  finish();
});
