// Same tokens with and without fast mode, from the Usage RPC to the screen.
import { MOCK, SHOTS, check, device, finish, run, signIn, wsClient } from './cdp.mjs';

const before = process.env.USAGE_BEFORE === '1';
const sizes = [[344, 882, 2.625], [412, 915, 2.625], [750, 832, 2.625], [840, 900, 2], [1316, 822, 2.25], [1280, 900, 1], [1536, 816, 1.25], [1440, 900, 1]];
const secondsAgo = Date.now() - 60_000;
const provider = 'openai-codex';
const astra = 'gpt-6.2-astra';
const fallbackModel = 'gpt-fixture-standard';
const add = async (model, extra) => {
  const r = await fetch(`${MOCK}/__mock/usage-row`, { method: 'POST', body: JSON.stringify({ ts: secondsAgo, provider, model, ...extra }) });
  if (!r.ok) throw new Error(`Could not add fixture usage: ${r.status}`);
};
const near = (a, b) => Math.abs(a - b) < 1e-8;
const base = (m) => m.provider === provider && m.model === astra;

run(async () => {
  const ws = await wsClient('Fast usage');
  const report = async () => (await ws.rpc('get_usage', { from: secondsAgo - 1000 })).result;
  const empty = await report();
  check(!empty.by_model_tier, 'no fast rows in a period without fast requests');
  await add(astra, { input: 1e6, output: 100_000, cache_read: 500_000, cache_write: 50_000 });
  for (let i = 0; i < 2; i++) await add(astra, { fast: !before, input: 300_000, output: 40_000, cache_read: 200_000 });
  await add(fallbackModel, { fast: !before, input: 6000, output: 1000 });
  const r = await report();
  ws.close();
  const expected = 12.7 + (before ? 8.16 : 16.32);
  const aggregate = r.by_model.filter(base);
  check(aggregate.length === 1 && aggregate[0].totals.requests === 3 && near(aggregate[0].totals.api_cost_usd, expected), 'aggregate includes both speeds exactly once', aggregate);
  check(r.by_day.flatMap(d => d.models.filter(base)).every(m => near(m.totals.api_cost_usd, expected)), 'daily chart includes the same priced Astra usage');
  const plan = (report) => report.subscriptions.find(s => s.provider === provider)?.api_cost_usd ?? 0;
  check(near(r.total.api_cost_usd - (empty.total.api_cost_usd ?? 0), expected + 0.03) && near(plan(r) - plan(empty), expected + 0.03), 'the JSON totals and plan comparison include the priced fast usage');
  check(!!r.total.api_fast_price_fallback === !before && !r.total.cost_fast_price_fallback, 'the API total names the fallback without marking the subscription bill');
  check(!!r.subscriptions.find(s => s.provider === provider)?.api_fast_price_fallback === !before, 'the plan comparison knows about the fallback');
  for (const [w, h, dpr] of sizes) {
    const p = await device();
    await p.viewport(w, h, dpr >= 2, dpr);
    await signIn(p, `Usage ${w}`);
    await p.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen?.(false); u.openSettings('usage'); })`);
    try {
      await p.waitFor(`[...document.querySelectorAll('.usage-model-name')].some(e => /astra/i.test(e.textContent))`, 10000);
    } catch (e) {
      console.log(await p.eval(`document.querySelector('.usage')?.innerText ?? document.body.innerText.slice(0, 800)`), p.errors);
      throw e;
    }
    for (const theme of ['dark', 'light']) {
      await p.theme(theme);
      const model = await p.eval(`(() => {
        const table = [...document.querySelectorAll('.usage-table')].find(t => t.querySelector('.usage-model-name'));
        const rows = [...table.tBodies[0].rows];
        const astra = rows.filter(r => /astra/i.test(r.cells[0].textContent));
        table.closest('.usage-card').scrollIntoView({block: 'start'});
        const wrap = table.parentElement;
        return { rows: astra.map(r => ({ index: r.rowIndex, price: r.querySelector('.usage-model-rate')?.innerText,
          requests: getComputedStyle(r.cells[1], '::after').content,
          fast: !!r.querySelector('.usage-model-fast svg'), cells: [...r.cells].slice(1).map(c => c.innerText) })),
          fallback: rows.find(r => /fixture-standard/i.test(r.cells[0].textContent))?.querySelector('.usage-model-rate')?.innerText,
          estimate: document.querySelector('.usage-kpis').innerText.includes('Some fast usage is estimated at the standard rate.'),
          over: wrap.scrollWidth - wrap.clientWidth };
      })()`);
      const label = `${w}-${theme}`;
      if (before) {
        check(model.rows.length === 1 && !model.rows[0].price, `${label}: baseline has one row and no visible price`);
      } else {
        const [normal, fast] = model.rows;
        check(model.rows.length === 2 && normal && fast && fast.index === normal.index + 1 && !normal.fast && fast.fast, `${label}: fast Astra follows normal Astra with a bolt`, model.rows);
        check(normal?.price === '$8 in · $40 out' && fast?.price === '$16 in · $80 out', `${label}: both prices visible without hover`, model.rows);
        check(normal?.cells.join() === '1,1M,100k,500k,50k,$12.70' && fast?.cells.join() === '2,600k,80k,400k,0,$16.32', `${label}: the rows show their own tokens and costs`, model.rows);
        if (w <= 560) check(/\brequest\b/.test(normal?.requests) && /\brequests\b/.test(fast?.requests), `${label}: narrow summaries say 1 request and 2 requests`, model.rows);
        check(model.fallback?.includes('standard rate'), `${label}: missing fast price names the fallback`, model.fallback);
        check(model.estimate, `${label}: the cost total says it includes a standard-rate estimate`);
        check(model.over <= 1, `${label}: the By model table fits without sideways scrolling`, model.over);
      }
      await p.shot(`${SHOTS}/usage-${label}.png`);
      if (!before) {
        const details = await p.eval(`(() => {
          const table = document.querySelector('.usage-table-models');
          const d = [...table.querySelectorAll('details')].find(e => e.querySelector('.usage-model-fast'));
          d.querySelector('summary').click();
          d.scrollIntoView({block:'center',behavior:'instant'});
          return { cache: d.querySelector('.usage-cache-rate')?.innerText,
            last: table.closest('.usage-card') === document.querySelector('.usage').lastElementChild,
            units: table.closest('.usage-card').innerText.includes('per million tokens'),
            snap: getComputedStyle(table.parentElement).scrollSnapType,
            overflow: table.parentElement.scrollWidth - table.parentElement.clientWidth };
        })()`);
        check(details.cache === 'Cache read $0.8 · write $20' && details.units && details.last, `${label}: rates per million and fast cache pricing in the last section`, details);
        check(details.snap === 'none' && details.overflow <= 1, `${label}: scrolling is free, including when cache pricing is open`, details);
        await p.shot(`${SHOTS}/cache-${label}.png`);
        await p.eval(`document.querySelector('.usage-rate-details[open] summary').click()`);
      }
    }
    check(!p.errors.length, `${w}: no browser errors`, p.errors);
    await p.close();
  }
  finish();
});
