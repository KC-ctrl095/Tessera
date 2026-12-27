// Account plan changes and model discovery beside the picker, desktop and folded phone.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';
const rpc = (p, method, args = {}) => p.eval(`__mod('lib/store.ts').then(m => m.call({method:${JSON.stringify(method)}, params:${JSON.stringify(args)}}))`);
const openModel = async (p) => {
  const direct = await p.eval(`(() => { const b = [...document.querySelectorAll('.pane.focused .model-chip, .pane.focused .model-sub')].find(e => e.offsetParent); b?.click(); return !!b })()`);
  if (!direct) {
    await p.click('.pane.focused .title-menu');
    await p.waitFor(`document.querySelector('.tile-opts .opt-model')`, 4000);
    await p.click('.tile-opts .opt-model');
  }
  await p.waitFor(`document.querySelector('.pop-model .model-group')`);
  await p.waitFor(`document.querySelector('.pop-model .model-refresh') && !document.querySelector('.pop-model .model-refresh').disabled`, 6000);
  // The mobile sheet moves during its entrance. Do not click stale coordinates.
  await p.eval(`Promise.all(document.querySelector('.pop-model').getAnimations().map(a => a.finished.catch(() => {})))`);
};
run(async () => {
  const sizes = [['desktop', 1440, 900, false, 1], ['phone', 344, 882, true, 2.625], ['fold', 673, 841, true, 2.625]];
  for (const [size, w, h, mobile, dpr, theme] of sizes.flatMap(s => ['dark', 'light'].map(theme => [...s, theme]))) {
    const label = `${size}-${theme}`;
    if (process.env.ONLY && !label.includes(process.env.ONLY)) continue;
    await mock('/__mock/reset');
    const p = await device();
    await p.viewport(w, h, mobile, dpr);
    await signIn(p, `Subscriptions ${label}`);
    await p.theme(theme);
    await rpc(p, 'complete_oauth', {provider:'openai-codex', input:'fixture-code'});
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_7d3a91e5c4b2', {pane:m.workspace.focused()}))`);
    await sleep(800);
    await p.eval(`__mod('lib/store.ts').then(m => { window.__modelRefreshes = 0; window.__modelBootstraps = 0; m.onBootstrapped(() => window.__modelBootstraps++); const list = m.api.listProviders; m.api.listProviders = (refresh) => { if (refresh) window.__modelRefreshes++; return list(refresh); }; })`);
    // Put a new release behind the provider while the app still has the old list.
    await rpc(p, 'mock_model_inventory', {provider:'openai-codex', models:[{id:'gpt-fixture-new'}], expire:true});
    await openModel(p);
    await p.waitFor(`[...document.querySelectorAll('.pop-model .model-item')].some(b => b.textContent.includes('gpt-fixture-new'))`, 5000);
    check(true, `${label}: opening a stale picker discovers a cloud release`);
    const before = await rpc(p, 'mock_model_inventory', {provider:'openai-codex'});
    await p.key('Escape', 'Escape', 0, 27);
    await openModel(p);
    const reopened = await rpc(p, 'mock_model_inventory', {provider:'openai-codex'});
    check(before.calls === reopened.calls, `${label}: reopening a fresh picker does not query the catalog`);
    await rpc(p, 'mock_model_inventory', {provider:'local', models:[{id:'local-fixture-new'}]});
    await p.click('.pop-model .model-refresh');
    await p.waitFor(`[...document.querySelectorAll('.pop-model .model-item')].some(b => b.textContent.includes('local-fixture-new'))`, 5000);
    check(true, `${label}: refresh discovers a new local model without leaving the picker`);
    const after = await rpc(p, 'mock_model_inventory', {provider:'openai-codex'});
    check(after.calls === before.calls, `${label}: explicit refresh respects the cloud cooldown`);
    const height = await p.eval(`document.querySelector('.pop-model .model-refresh').getBoundingClientRect().height`);
    check(height >= 40, `${label}: refresh has a usable touch target`, height);
    await p.shot(`${SHOTS}/model-refresh-${label}.png`);
    await rpc(p, 'mock_model_inventory', {provider:'local', models:[]});
    await p.click('.pop-model .model-refresh');
    await p.waitFor(`![...document.querySelectorAll('.pop-model .model-item')].some(b => b.textContent.includes('local-fixture-new'))`, 5000);
    check(true, `${label}: a successful empty inventory removes deleted local models`);
    await p.key('Escape', 'Escape', 0, 27);
    const refreshes = await p.eval(`__modelRefreshes`);
    const bootstraps = await p.eval(`__modelBootstraps`);
    await mock('/__mock/drop');
    await p.waitFor(`__modelBootstraps > ${bootstraps}`, 15000);
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.ready && m.state.conn.state === 'connected')`, 15000);
    await p.eval(`__mod('lib/store.ts').then(m => m.reloadModels())`);
    check(await p.eval(`__modelRefreshes`) === refreshes, `${label}: reconnect does not restart the model refresh window`);
    await rpc(p, 'mock_account_plan', {provider:'openai-codex', plan:'pro'});
    await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('usage'))`);
    await p.waitFor(`document.querySelector('.usage') && document.querySelector('.usage-sub .usage-plan-note')`, 7000);
    await p.clickText('.usage-pricing button', 'Subscription');
    const checked = await rpc(p, 'mock_account_plan', {provider:'openai-codex', plan:'plus'});
    await rpc(p, 'get_usage');
    const throttled = await rpc(p, 'mock_account_plan', {provider:'openai-codex'});
    check(throttled.calls === checked.calls, `${label}: Usage reopens and refreshes share the 10-minute cooldown`);
    await rpc(p, 'mock_account_plan', {provider:'openai-codex', plan:'plus', expire:true});
    await p.click('.usage-bar .icon-btn');
    // The plan card follows the change; the dated history of changes is not shown.
    await p.waitFor(`/Plus/.test(document.querySelector('.usage-sub')?.textContent ?? document.body.innerText)`, 7000);
    check(await p.eval(`!document.querySelector('.usage-plan-change') && !/plan changed from/.test(document.body.innerText)`), `${label}: an open Usage view follows the plan change without a history line`);
    await p.shot(`${SHOTS}/subscription-change-${label}.png`);
    const report = await rpc(p, 'get_usage');
    check(report.subscriptions.find(s => s.provider === 'openai-codex')?.monthly_usd === 20, `${label}: downgrade follows the standard price`);
    await rpc(p, 'set_subscription', {provider:'openai-codex', plan:'Plus', monthly_usd:12});
    await rpc(p, 'mock_account_plan', {provider:'openai-codex', plan:'pro', expire:true});
    const custom = await rpc(p, 'get_usage');
    check(custom.subscriptions.find(s => s.provider === 'openai-codex')?.monthly_usd === 12, `${label}: a custom monthly fee survives an upgrade`);
    check(custom.subscriptions.find(s => s.provider === 'openai-codex')?.plan_changes.some(n => n.includes('from Plus to Pro on')), `${label}: upgrade adds its dated note too`);

    await mock('/__mock/claude-code?state=ready');
    const at = Date.now();
    const weekly = {window:'weekly', label:'Weekly limit', used_percent:36, resets_at:at + 3 * 86_400_000, updated_at:at};
    const five = {window:'five_hour', label:'5-hour limit', used_percent:25, resets_at:at + 3_600_000, updated_at:at};
    await rpc(p, 'mock_account_plan', {provider:'claude-code', plan:'max_5x', expire:true});
    await rpc(p, 'mock_plan_limits', {provider:'claude-code', limits:[five, weekly]});
    await rpc(p, 'get_usage');
    await p.click('.usage-bar .icon-btn');
    await p.waitFor(`[...document.querySelectorAll('.usage-sub')].find(c => c.textContent.includes('Claude'))?.textContent.includes('Max · $100/month')`, 7000);
    check(await p.eval(`[...document.querySelectorAll('.usage-sub')].find(c => c.textContent.includes('Claude')).querySelectorAll('[role=meter]').length`) === 2, `${label}: Max retains the 5-hour and weekly meters`);

    await rpc(p, 'mock_account_plan', {provider:'claude-code', plan:'max_20x', expire:true});
    await rpc(p, 'mock_plan_limits', {provider:'claude-code', limits:[weekly]});
    const ultra = await rpc(p, 'get_usage');
    await p.click('.usage-bar .icon-btn');
    await p.waitFor(`[...document.querySelectorAll('.usage-sub')].find(c => c.textContent.includes('Claude'))?.textContent.includes('Ultra · $200/month')`, 7000);
    const claude = ultra.subscriptions.find(s => s.provider === 'claude-code');
    check(claude.plan === 'Ultra' && claude.monthly_usd === 200, `${label}: old Max 20x identifier follows the renamed Ultra plan`);
    const card = `[...document.querySelectorAll('.usage-sub')].find(c => c.textContent.includes('Claude'))`;
    check(await p.eval(`${card}.querySelectorAll('[role=meter]').length`) === 1 && await p.eval(`${card}.querySelector('[role=meter]').getAttribute('aria-label')`) === 'Weekly limit', `${label}: weekly-only Claude replaces the old set without an empty 5-hour bar`);
    check(!await p.eval(`${card}.textContent.includes('No 5-hour limit on this plan')`), `${label}: a missing window does not guess account verification`);
    const overflow = await p.eval(`document.querySelector('.settings-body').scrollWidth - document.querySelector('.settings-body').clientWidth`);
    check(overflow <= 1, `${label}: weekly-only Ultra fits the screen`, overflow);
    await p.eval(`${card}.scrollIntoView({block:'center'})`);
    await p.shot(`${SHOTS}/claude-ultra-weekly-${label}.png`);
    await rpc(p, 'mock_plan_limits', {provider:'claude-code', limits:[{...five, resets_at:at - 1}, weekly]});
    const expired = await rpc(p, 'get_usage');
    check(expired.subscriptions.find(s => s.provider === 'claude-code').limits.length === 1, `${label}: an expired 5-hour window is dropped too`);
    check(p.errors.length === 0, `${label}: no browser errors`, p.errors);
    await p.close();
  }
  finish();
});
