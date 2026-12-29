// Settings → Usage: the chart first, then what the time it shows adds up to: subscriptions, each with its 5-hour and
// weekly limits (how much is used, when it resets, how fresh that is), and the totals (tokens in, out, cached, all),
// with each model last. A column tapped or clicked stays picked, and all of it is then about that day, until × or
// Escape, or another column, is chosen; hovering with a mouse names a column. Desktop, a folded phone (344 px), an
// unfolded one, light and dark.
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";
import { DATE, hair, inView, settle } from "./usage-cols.mjs";

const MIN = 60_000;
const DAY = 86_400_000;

run(async () => {
  const ws = await wsClient("usage script");
  const t = Date.now();
  // What each provider last reported: ChatGPT both windows; Claude both, the weekly one close, and
  // Opus's own weekly limit reached (Claude gives only a status for that one).
  const setLimits = async () => {
    const now = Date.now();
    await ws.rpc("mock_plan_limits", {
      provider: "openai-codex",
      limits: [
        { window: "five_hour", label: "5-hour limit", used_percent: 42, resets_at: now + 130.5 * MIN, updated_at: now - 12 * MIN },
        { window: "weekly", label: "Weekly limit", used_percent: 18, resets_at: now + 3 * DAY + 5 * 3_600_000, updated_at: now - 12 * MIN },
      ],
    });
    await ws.rpc("mock_plan_limits", {
      provider: "claude-code",
      limits: [
        { window: "five_hour", label: "5-hour limit", used_percent: 64, status: "ok", resets_at: now + 47.5 * MIN, updated_at: now - 20_000 },
        { window: "weekly", label: "Weekly limit", used_percent: 86, resets_at: now + 2 * DAY, updated_at: now - 20_000 },
        { window: "weekly_opus", label: "Weekly limit, Opus", status: "reached", resets_at: now + 20 * 3_600_000, updated_at: now - 20_000 },
      ],
    });
  };
  await setLimits();
  const from = (n) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - n);
    return d.getTime();
  };
  const want = (await ws.rpc("get_usage", { from: from(29) })).result;
  check(want.subscriptions.map((s) => s.provider).join() === "openai-codex,claude-code", "the mock lists Claude by its current limits alone (as the server does)", want.subscriptions);

  const p = await device();
  await p.viewport(1280, 900);
  await signIn(p, "Usage desktop");
  await p.theme("dark");
  await p.eval(`localStorage.removeItem('tessera.usage.pricing')`);
  const open = async (m = p) => {
    await m.eval(`__mod('lib/ui.ts').then(u => { u.setDrawerOpen?.(false); u.openSettings('usage'); })`);
    await m.waitFor(`document.querySelector('.usage .kpi')`, 8000);
    await sleep(400);
  };
  await open();

  // ── the chart, then what it adds up to ──
  const order = await p.eval(`(() => { const s = document.querySelector('.usage-table-models'), k = document.querySelector('.usage-kpis'), c = document.querySelector('.usage-plot'); return !!(s && k && c && (c.compareDocumentPosition(k) & 4) && (k.compareDocumentPosition(s) & 4) && s.closest(".usage-card") === document.querySelector(".usage").lastElementChild); })()`);
  check(order, "the chart first, then the totals, By model last");
  const cards = () =>
    p.eval(`[...document.querySelectorAll('.usage-sub')].map(c => ({
      title: c.querySelector('.setting-title').textContent,
      meters: [...c.querySelectorAll('.usage-limit')].map(l => ({
        name: l.querySelector('.usage-limit-name').textContent, value: l.querySelector('.usage-limit-value').textContent,
        reset: l.querySelector('.usage-limit-reset')?.textContent ?? '', cls: l.className, fill: l.querySelector('.usage-limit-fill').style.transform,
        now: l.querySelector('[role=meter]').getAttribute('aria-valuenow'), text: l.querySelector('[role=meter]').getAttribute('aria-valuetext') })),
      credits: c.querySelector('.usage-credits')?.textContent ?? '',
      asof: c.querySelector('.usage-limits-asof')?.textContent ?? '', none: c.querySelector('.usage-limits-none')?.textContent ?? '',
      plans: c.querySelectorAll('.usage-plan-form').length }))`);
  let subs = await cards();
  check(subs.length === 2 && /ChatGPT/.test(subs[0].title) && /Claude/.test(subs[1].title), "a card for each subscription", subs.map((s) => s.title));
  const gpt = subs[0];
  check(gpt.meters.map((m) => m.name).join() === "5-hour limit,Weekly limit", "ChatGPT: a 5-hour and a weekly meter", gpt.meters);
  check(gpt.meters[0].value === "42% used" && gpt.meters[0].fill === "scaleX(0.42)" && gpt.meters[0].now === "42", "…how much is used, as a meter", gpt.meters[0]);
  check(/^Resets in 2 h 1?\d min$/.test(gpt.meters[0].reset), "…when the 5-hour window resets, as a countdown", gpt.meters[0].reset);
  check(/^Resets \S+ \d/.test(gpt.meters[1].reset) && !/in /.test(gpt.meters[1].reset), "…and the weekly one by its day and time", gpt.meters[1].reset);
  // The minute it was told, as every moment is written (lib/when.ts); one more can have begun since.
  const told = await p.eval(`[12, 13].map((m) => { const at = new Date(Date.now() - m * 60000); return 'Updated ' + (at.getDate() === new Date().getDate() ? '' : 'yesterday, ') + at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + ' · reported by the provider'; })`);
  check(told.includes(gpt.asof.trim()), "…and how fresh the numbers are, to the minute", { asof: gpt.asof, told });
  check(/42% used, Resets in/.test(gpt.meters[0].text ?? ""), "a screen reader hears the share and the reset", gpt.meters[0].text);
  check(gpt.plans === 0, "API prices view: no plan pickers in the cards");
  const claude = subs[1];
  check(claude.meters.length === 3 && claude.meters[2].name === "Weekly limit, Opus", "Claude: a model's own weekly limit joins the two", claude.meters.map((m) => m.name));
  check(/\bwarn\b/.test(claude.meters[1].cls) && claude.meters[1].value === "86% used", "close to a limit: marked, in words too", claude.meters[1]);
  check(/\bfull\b/.test(claude.meters[2].cls) && claude.meters[2].value === "Reached" && claude.meters[2].fill === "scaleX(1)", "a reached limit without a share: full and Reached", claude.meters[2]);
  check(/Resets in 4[78] min/.test(claude.meters[0].reset), "under an hour: minutes", claude.meters[0].reset);
  check(/Updated just now/.test(claude.asof), "just reported: just now", claude.asof);
  const icons = await p.eval(`[...document.querySelectorAll('.usage-limit')].map(l => !!l.querySelector('.usage-limit-value .icon'))`);
  check(icons.join() === "false,false,false,true,true", "a mark beside close and reached limits only (never colour alone)", icons);
  await p.shot(`${SHOTS}/usage-desk-dark.png`);

  // ── totals ──
  const kpis = await p.eval(`[...document.querySelectorAll('.usage .kpi')].map(k => [k.querySelector('.kpi-label').textContent, k.querySelector('.kpi-value').textContent, k.title])`);
  // Not the app's code: three digits at most, k M B T, and a number that rounds up to 1,000 of its unit moves to the next.
  const fmt = (n) => {
    if (n < 1000) return String(n);
    const units = ["k", "M", "B", "T"];
    let v = n, i = 0;
    while (v >= 1000 && i < units.length) {
      v /= 1000;
      i++;
    }
    let s = Number(v.toPrecision(3));
    if (s >= 1000 && i < units.length) {
      s = 1;
      i++;
    }
    return `${s}${units[i - 1]}`;
  };
  const tot = want.total;
  const all = tot.input + tot.output + tot.cache_read + tot.cache_write;
  check(kpis.map((k) => k[0]).slice(0, 5).join() === "Requests,Tokens in,Tokens out,Cache read · write,All tokens", "totals: requests, tokens in, out, cached and all", kpis.map((k) => k[0]));
  check(kpis[1][1] === fmt(tot.input) && kpis[2][1] === fmt(tot.output) && kpis[4][1] === fmt(all), "…the server's numbers", { kpis, tot });
  check(kpis[4][2].replace(/\D/g, "") === String(all), "…exact on hover", kpis[4][2]);
  check(all >= 1e9 && /^\d(\.\d+)?B$/.test(kpis[4][1]) && /^\d+(\.\d+)?B · /.test(kpis[3][1]), "a billion tokens or more reads in billions (1.5B, not 1500M)", { all, kpis: kpis.slice(1, 5) });
  const page = await p.eval(`document.querySelector('.usage').innerText`);
  check(!/\b\d{4,}[kMBT]\b/.test(page), "…and no number on the page is written like 1000M or 2500M", page.match(/\b\d{4,}[kMBT]\b/g));
  const edges = [[0, "0"], [999, "999"], [1000, "1k"], [1005, "1.01k"], [1234, "1.23k"], [9995, "10k"], [42300, "42.3k"], [99949, "99.9k"], [99950, "100k"], [262144, "262k"],
    [999499, "999k"], [999500, "1M"], [999999, "1M"], [1000000, "1M"], [1048576, "1.05M"], [15300000, "15.3M"], [123456789, "123M"], [999499999, "999M"], [999500000, "1B"],
    [1499999999, "1.5B"], [1500000000, "1.5B"], [2500000000, "2.5B"], [15300000000, "15.3B"], [999999999999, "1T"], [2500000000000, "2.5T"]];
  const got = await p.eval(`__mod('lib/util.ts').then((u) => ${JSON.stringify(edges.map((e) => e[0]))}.map((n) => u.fmtTokens(n)))`);
  check(JSON.stringify(got) === JSON.stringify(edges.map((e) => e[1])), "the number format: at most three digits, k M B T, rounding up carries to the next unit (999,500 is 1M; 1,499,999,999 is 1.5B; 2.5e9 is 2.5B)", edges.filter((e, i) => got[i] !== e[1]).map((e) => [e[0], e[1], got[edges.indexOf(e)]]));
  check(kpis[5][0] === "At API prices" && kpis[5][1].startsWith("$"), "…and the cost last", kpis[5]);
  const kpiRows = await p.eval(`new Set([...document.querySelectorAll('.usage .kpi')].map(k => Math.round(k.getBoundingClientRect().top))).size`);
  check(kpiRows === 2, "desktop: the totals in two even rows", kpiRows);

  // ── the chart: hover names a day, a click picks it and everything under the chart is about that day ──
  const dayKey = (i) => { const k = new Date(from(29)); k.setDate(k.getDate() + i); return `${k.getFullYear()}-${String(k.getMonth() + 1).padStart(2, "0")}-${String(k.getDate()).padStart(2, "0")}`; };
  const used = (i) => want.by_day.find((x) => x.day === dayKey(i));
  const tokensOf = (t) => t.input + t.output + t.cache_read + t.cache_write;
  const share = (v, of) => (v / of < 0.005 ? "<1%" : `${Math.round((v / of) * 100)}%`);
  const shown = (m = p) =>
    m.eval(`(() => { const q = (s) => document.querySelector(s), kpi = (l) => [...document.querySelectorAll('.usage .kpi')].find((k) => k.querySelector('.kpi-label').textContent === l).querySelector('.kpi-value').textContent;
      return { when: ${DATE}, value: q('.usage-read-value strong').textContent, requests: kpi('Requests'), input: kpi('Tokens in'), output: kpi('Tokens out'),
        models: [...document.querySelectorAll('.usage-models li')].map((l) => [l.querySelector('.usage-models-name').textContent, l.querySelector('strong').textContent, l.querySelector('.usage-models-share').textContent]),
        picked: !!q('.usage-back'), dim: !!q('.usage-bars.dim'), tip: !!q('.usage-tip') }; })()`);
  let cols = await inView(p);
  check(cols.length === 30, "30 columns, a day each", cols.length);
  // A day 20 days in, or the nearest one with use (the mock leaves about one day in eight quiet).
  const at = [20, 19, 21, 18, 22, 17, 23, 16].find((i) => used(i)) ?? 20;
  const list = await shown();
  const named = list.models.filter(([name]) => !/other models$/.test(name));
  const size = (s) => (s.endsWith("B") ? 1e9 : s.endsWith("M") ? 1e6 : s.endsWith("k") ? 1e3 : 1) * parseFloat(s);
  check(named.length >= 2 && named.every((m, i) => !i || size(m[1]) <= size(named[i - 1][1])), "the models under the chart, biggest first", named);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cols[at].x, y: cols[at].y });
  await sleep(200);
  let d = await shown();
  check(d.when === cols[at].when && d.value === fmt(tokensOf(used(at).totals)) && d.dim && !d.tip && !d.picked, "hover: the line over the chart names the day and its number, the others quieter, no popup", d);
  await p.shot(`${SHOTS}/usage-hover-desk-dark.png`);
  await p.mouse(cols[at].x, cols[at].y);
  await settle(p);
  d = await shown();
  const day = used(at);
  check(d.picked && d.when === cols[at].when, "click: the day is picked", d);
  check(d.requests === day.totals.requests.toLocaleString() && d.input === fmt(day.totals.input) && d.output === fmt(day.totals.output), "…the totals under the chart are its requests and tokens in and out", { d, day: day.totals });
  const by = day.models.map((m) => [fmt(tokensOf(m.totals)), share(tokensOf(m.totals), tokensOf(day.totals))]).sort().join();
  const listed = d.models.filter((m) => m[1] !== "–").map((m) => [m[1], m[2]]).sort().join();
  check(listed === by && by.length > 0, "…and each model's share of it", { listed, by });
  const line = await hair(p);
  check(line !== null && Math.abs(line - cols[at].x) < 2, "…marked in the chart", { line, column: cols[at].x });
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
  await sleep(300);
  d = await shown();
  check(d.when === cols[at].when && d.dim, "the mouse leaving keeps it, the other days quieter", d);
  await p.shot(`${SHOTS}/usage-detail-desk-dark.png`);
  await p.mouse(cols[25].x, cols[25].y);
  await settle(p);
  d = await shown();
  check(d.when === cols[25].when && Math.abs((await hair(p)) - cols[25].x) < 2, "another column: that day, marked there", d.when);
  await p.click(".usage .kpi");
  await sleep(200);
  check((await shown()).when === cols[25].when, "a click on the numbers keeps it (they are its)");
  await p.click(".usage-back");
  await settle(p);
  d = await shown();
  check(!d.picked && !d.dim, "× shows all 30 days again", d);
  // keyboard
  await p.eval(`document.querySelector('.usage-plot svg').focus()`);
  await p.key("ArrowLeft", "ArrowLeft", 0, 37);
  await sleep(100);
  d = await shown();
  check(d.picked, "the arrow keys pick a day", d.when);
  const lastDay = d.when;
  await p.key("ArrowLeft", "ArrowLeft", 0, 37);
  await sleep(100);
  check((await shown()).when !== lastDay, "…and move along", (await shown()).when);
  await p.key("Escape", "Escape", 0, 27);
  await sleep(200);
  check(!(await shown()).picked && (await p.eval(`!!document.querySelector('.usage')`)), "Escape lets it go and keeps Settings open");
  // a new period: nothing picked
  cols = await inView(p);
  await p.mouse(cols[3].x, cols[3].y);
  await p.clickText(".usage-ranges button", "1W");
  await settle(p);
  check(!(await shown()).picked && (await inView(p)).length === 7, "another period: other columns, nothing picked");
  await p.clickText(".usage-ranges button", "1M");
  await settle(p);

  // A full ChatGPT window is not necessarily a blocked account. Each new report replaces the last.
  for (const [status, balance, value, detail] of [
    ["available", "1,000.00", "Using credits", "Over the plan's limit. 1,000.00 credits left."],
    ["unlimited", undefined, "Using credits", "Over the plan's limit. Credits are unlimited."],
    ["depleted", undefined, "No credits", "Credits depleted."],
    [undefined, undefined, "Reached", ""],
  ]) {
    const now = Date.now();
    await ws.rpc("mock_plan_limits", {
      provider: "openai-codex",
      limits: [
        { window: "five_hour", label: "5-hour limit", used_percent: 42, resets_at: now + 130 * MIN, updated_at: now },
        { window: "weekly", label: "Weekly limit", used_percent: 100, resets_at: now + DAY, updated_at: now },
      ],
      credits: status && { status, balance, updated_at: now },
    });
    await p.click(".usage-bar .icon-btn");
    await sleep(700);
    const [plan, other] = await cards();
    const meter = plan.meters[1];
    if (status) {
      const spans = await p.eval(`(() => {
        const line = document.querySelector('.usage-credits'), rect = line.getBoundingClientRect();
        const meters = line.closest('.usage-sub').querySelector('.usage-limits').getBoundingClientRect();
        const words = document.createRange(); words.selectNodeContents(line);
        return rect.top >= meters.bottom && rect.width >= meters.width - 1 && words.getBoundingClientRect().right > meters.left + meters.width / 2;
      })()`);
      check(spans, `${status} credits run under both meters, not just the left one`);
    }
    check(meter.now === "100" && meter.value === value && meter.text.startsWith(value + ", Resets") &&
      meter.cls.includes("full") === (value !== "Using credits"), `weekly limit with ${status ?? "unknown"} credits`, meter);
    check(plan.credits === detail && plan.asof.includes("reported by the provider") && !other.credits,
      `only ChatGPT shows its ${status ?? "unknown"} credits with the provider source`, plan);
  }

  // ── limits that reset since, and none yet ──
  await ws.rpc("mock_plan_limits", {
    provider: "openai-codex",
    limits: [{ window: "five_hour", label: "5-hour limit", used_percent: 97, resets_at: Date.now() - 2 * 3_600_000, updated_at: Date.now() - 3 * 3_600_000 }],
  });
  await ws.rpc("mock_plan_limits", { provider: "claude-code", limits: [] });
  await fetch(MOCK + "/__mock/claude-code?state=ready", { method: "POST" });
  await p.click(".usage-bar .icon-btn");
  await sleep(900);
  subs = await cards();
  check(subs[0].meters.length === 0 && /after its next reply/.test(subs[0].none), "an expired window disappears instead of keeping an empty bar", subs[0]);
  check(/after its next reply/.test(subs[1]?.none ?? ""), "signed in, nothing reported yet: when the limits come", subs[1]);
  await p.shot(`${SHOTS}/usage-limits-reset-desk-dark.png`);
  await setLimits();
  await p.click(".usage-bar .icon-btn");
  await sleep(900);

  // ── Subscription view: the plan under the limits ──
  await p.clickText(".usage-pricing button", "Subscription");
  await sleep(900);
  subs = await cards();
  check(subs.length === 2 && subs.every((s) => s.meters.length >= 2 && s.plans === 0), "Subscription view: the same plan limits, estimates not editable until asked", subs.map((s) => [s.meters.length, s.plans]));
  await p.clickText('.usage-sub button', 'Edit estimate');
  check(await p.eval(`!!document.querySelector('.usage-plan-form input[aria-label="Monthly price in US dollars"]') && document.querySelector('.usage-sub').textContent.includes('not your subscription or your bill')`), 'Edit estimate offers a manual fee and explains its effect');
  await p.shot(`${SHOTS}/usage-sub-desk-dark.png`);
  await p.clickText(".usage-pricing button", "API prices");
  await sleep(500);
  await p.theme("light");
  await sleep(300);
  await p.shot(`${SHOTS}/usage-desk-light.png`);
  const light = await inView(p);
  await p.mouse(light[22].x, light[22].y);
  await settle(p);
  await p.shot(`${SHOTS}/usage-detail-desk-light.png`);
  check(p.errors.length === 0, "desktop: no errors", p.errors);
  await p.close();

  // ── the phone, folded and unfolded ──
  for (const [name, w, h] of [["phone", 344, 882], ["fold", 884, 1104]]) {
    const m = await device();
    await m.viewport(w, h, true, 2);
    await signIn(m, `Usage ${name}`);
    for (const theme of ["dark", "light"]) {
      await m.theme(theme);
      await open(m);
      await m.eval(`document.querySelector('.settings-body').scrollTop = 0`);
      await sleep(200);
      await m.shot(`${SHOTS}/usage-${name}-${theme}.png`);
      const controls = await m.eval(`[...document.querySelectorAll('.usage-chart-bar .segmented button')].map(b => [b.offsetWidth,b.offsetHeight])`);
      check(controls.length === 3 && controls.every(([w,h]) => w >= 44 && h >= 44), `${name} ${theme}: each chart button gets a full touch target`, controls);
      const over = await m.eval(`(() => { const b = document.querySelector('.settings-body'); return b.scrollWidth - b.clientWidth; })()`);
      check(over <= 1, `${name} ${theme}: the page fits the width`, over);
      const clipped = await m.eval(`[...document.querySelectorAll('.usage-limit-line, .kpi, .usage-read-value, .usage-when-text')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.textContent)`);
      check(clipped.length === 0, `${name} ${theme}: nothing cut off in the chart's words, the meters and totals`, clipped);
      if (theme === "light") continue;
      if (name === "phone") {
        const two = await m.eval(`(() => { const r = [...document.querySelectorAll('.usage-sub')][0].querySelectorAll('.usage-limit'); return r.length === 2 && r[1].getBoundingClientRect().top > r[0].getBoundingClientRect().bottom; })()`);
        check(two, "phone: the meters stack");
        const cols = await m.eval(`new Set([...document.querySelectorAll('.usage .kpi')].map(k => Math.round(k.getBoundingClientRect().left))).size`);
        check(cols === 2, "phone: totals two by two", cols);
      }
      // tap a column: the day stays picked, and everything under the chart is about it
      let cols = await inView(m);
      const one = cols[18], two = cols[26];
      await m.tap(one.x, one.y);
      await settle(m);
      let dd = await shown(m);
      check(dd.picked && dd.dim && dd.when === one.when, `${name}: a tapped column stays picked`, dd);
      const line = await hair(m);
      check(Math.abs(line - one.x) < 2, `${name}: marked at the tapped column`, { line, column: one.x });
      await m.shot(`${SHOTS}/usage-detail-${name}-${theme}.png`);
      const fits = await m.eval(`(() => { const r = document.querySelector('.usage-chart').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })()`);
      check(fits, `${name}: the chart and what it names fit the screen`);
      const covered = await m.eval(`(() => { const all = [...document.querySelectorAll('.usage-read .icon-btn, .usage-when :is(.btn, .icon-btn)')].map((e) => [e.getAttribute('aria-label') ?? e.textContent.trim(), e.getBoundingClientRect()]); return all.flatMap(([a, r], i) => all.slice(i + 1).filter(([, s]) => Math.min(r.right, s.right) - Math.max(r.left, s.left) > 0.5 && Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top) > 0.5).map(([b]) => a + ' under ' + b)); })()`);
      check(covered.length === 0, `${name}: the buttons over the chart don't cover each other`, covered);
      // scrolling (a swipe) keeps it
      const body = await m.eval(`(() => { const r = document.querySelector('.settings-body').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height * 0.7]; })()`);
      await m.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: body[0], y: body[1] }] });
      for (let k = 1; k <= 8; k++) {
        await m.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: body[0], y: body[1] - k * 20 }] });
        await sleep(16);
      }
      await m.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(500);
      check((await shown(m)).when === one.when, `${name}: a swipe keeps it`);
      // another column, then elsewhere, then ×
      cols = await inView(m);
      const other = cols.find((c) => c.when === two.when);
      await m.tap(other.x, other.y);
      await settle(m);
      const dd2 = await shown(m);
      check(dd2.when === two.when && Math.abs((await hair(m)) - other.x) < 2, `${name}: another column moves it there`, { a: dd.when, b: dd2.when });
      const k = await m.eval(`(() => { const e = document.querySelector('.usage .kpi'); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      await m.tap(k[0], k[1]);
      await sleep(400);
      check((await shown(m)).when === two.when, `${name}: a tap on the numbers keeps it (they are its)`);
      await m.click(".usage-back");
      await settle(m);
      check(!(await shown(m)).picked, `${name}: × lets it go`);
    }
    check(m.errors.length === 0, `${name}: no errors`, m.errors);
    await m.close();
  }
  // ── By model where its columns are tightest, beside the settings' own list ──
  const m = await device();
  await m.viewport(840, 769, true, 2);
  await signIn(m, "Usage by model");
  await open(m);
  const table = await m.eval(`(() => {
    const words = (e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect(); };
    const all = document.querySelector('.usage-table-models'), rows = [...all.rows].map(r => [...r.cells].slice(1).map(c => [c.textContent, words(c)]));
    return {
      columns: rows[0].length,
      near: rows.flatMap(r => r.slice(1).flatMap(([t, b], i) => b.left - r[i][1].right < 12 ? [r[i][0] + ' ' + t] : [])),
      under: all.getBoundingClientRect().top - all.closest('.usage-card').querySelector('.setting-help').getBoundingClientRect().bottom,
      costs: rows.map(r => r.at(-1)[0]).filter(t => /^\\$/.test(t)),
      over: all.getBoundingClientRect().right - all.closest('.usage-card').getBoundingClientRect().right,
    };
  })()`);
  check(table.columns === 6 && table.near.length === 0 && table.under >= 8 && table.over <= 0, "by model: every number stands by itself, and the table under its words and inside its card", table);
  check(table.costs.length > 0 && table.costs.every((c) => !/\d{4}/.test(c)), "by model: thousands of dollars are written like every other thousand", table.costs);
  await m.shot(`${SHOTS}/usage-by-model.png`);
  // Narrower: a model's numbers are one line under its name, what they cost stands beside the name.
  await m.viewport(693, 769, true, 2);
  await sleep(400);
  const rows = await m.eval(`(() => {
    const words = (e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect(); };
    const all = document.querySelector('.usage-table-models'), card = all.closest('.usage-card').getBoundingClientRect();
    return [...all.tBodies[0].rows].map(r => {
      const name = words(r.querySelector('.usage-model-name')), numbers = [...r.cells].slice(1, 4).map(words), cost = words(r.cells[6]);
      return { name: r.querySelector('.usage-model-name').textContent.trim(), lines: new Set(numbers.map(n => Math.round(n.top))).size, under: numbers[0].top >= name.bottom, left: numbers[0].left - name.left,
        beside: Math.abs((cost.top + cost.bottom) / 2 - (name.top + name.bottom) / 2), clear: cost.left - name.right, inside: card.right - Math.max(cost.right, ...numbers.map(n => n.right)) };
    });
  })()`);
  check(rows.length > 3 && rows.every((r) => r.lines === 1 && r.under && Math.abs(r.left) < 1 && r.beside <= 1 && r.clear >= 12 && r.inside >= 12), "by model on the open Fold: a model's numbers are one line under its name, inside the card, its cost beside the name", rows);
  await m.shot(`${SHOTS}/usage-by-model-fold.png`);
  await m.close();

  // ── what costs nothing, and what nobody knows the price of: the same word in every table, and the total says what isn't in it ──
  await mock("/__mock/reset?usage=rows");
  const noon = (back) => { const d = new Date(); d.setDate(d.getDate() - back); d.setHours(12, 0, 0, 0); return d.getTime(); };
  const add = (rows) => fetch(MOCK + "/__mock/usage-row", { method: "POST", body: JSON.stringify(rows) });
  const home = { provider: "local", model: "qwen3-32b", input: 40_000, output: 9000 }, passed = { ...home, model: "claude-opus-5-6" };
  await add([{ ...home, ts: Date.now() - 1000 }, { ...passed, ts: noon(1) }, { ts: noon(2), provider: "openai-codex", model: "gpt-6.2-astra", input: 10_000, output: 2000 }, { ...home, ts: noon(3) }, { ...passed, ts: noon(3) }]);
  const c = await device();
  await c.viewport(1233, 1974, true, 1);
  // (The page looks every half minute: here that moment comes when it is called.)
  await c.send("Page.addScriptToEvaluateOnNewDocument", { source: `{ const real = setInterval; window.__beats = new Set(); window.setInterval = (f, ms, ...a) => (ms === 30000 && __beats.add(f), real(f, ms, ...a)); }` });
  await signIn(c, "Counter");
  await open(c);
  await c.clickText(".usage-ranges button", "1W");
  await sleep(700);
  await c.click(".usage-days > summary");
  await sleep(300);
  const says = await c.eval(`(() => { const last = (sel) => [...document.querySelectorAll(sel)].map((r) => r.lastElementChild.textContent.trim()); return {
    days: last('.usage-days tbody tr'), models: Object.fromEntries([...document.querySelectorAll('.usage-table-models tbody tr')].map((r) => [r.querySelector('.usage-model-name').textContent.trim(), r.lastElementChild.textContent.trim()])),
    total: [...document.querySelectorAll('.usage .kpi')].at(-1).innerText.split('\\n').slice(1), note: document.querySelector('.usage-unpriced-line')?.textContent ?? '' }; })()`);
  check(says.days.length === 4 && says.days[0] === "Free" && says.days[1] === "Unknown" && /^\$0\.\d/.test(says.days[2]) && says.days[3] === "Unknown", "per day: a day of a model at home is free, one with a model that is only passed on from home is unknown", says);
  check(says.models["Qwen3 32B"] === "Free" && says.models["Opus 5.6"] === "Unknown", "by model: the same words", says);
  check(says.total[0] === says.days[2] && says.total[1] === "Known prices only" && says.note.includes("No price known for Opus 5.6."), "the total says that a price is missing in it, and which", says);
  await c.eval(`document.querySelector('.usage-days').scrollIntoView({ block: 'start' })`);
  await c.shot(`${SHOTS}/usage-words-dark.png`);

  // ── left open while something is used, here or on another device ──
  const requests = () => c.eval(`document.querySelector('.usage .kpi .kpi-value').textContent`);
  /** Half a minute is over: whether the page asks. */
  const beat = () => c.eval(`(() => { __beats.forEach((f) => f()); return !!document.querySelector('.usage-bar .icon-btn.spin'); })()`);
  check((await requests()) === "5" && !(await beat()), "nothing was used since: it doesn't ask again");
  const chat = (await ws.rpc("create_session", { title: "On the phone" })).result.id;
  await ws.rpc("send", { session_id: chat, content: [{ type: "text", text: "hello" }] });
  for (let i = 0; i < 60 && (await ws.rpc("get_session", { session_id: chat })).result.info.status !== "idle"; i++) await sleep(250);
  await add({ ...home, ts: Date.now() - 500 });
  await sleep(300);
  const before = await requests(), asks = await beat();
  await c.waitFor(`document.querySelector('.usage .kpi .kpi-value').textContent === '6'`, 5000).catch(() => {});
  check(before === "5" && asks && (await requests()) === "6", "an answer on another device: it is in the open page half a minute later", { before, asks, now: await requests() });
  check(!(await beat()), "…and then it rests again");
  check(c.errors.length === 0, "left open: no errors", c.errors);
  await c.close();
  ws.close();
  check(Date.now() - t < 600_000, "ran in time");
  finish();
});
