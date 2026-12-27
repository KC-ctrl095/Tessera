// What Settings does to the look of the app, and what its pages have in common: five text sizes to tap that
// grow everything with nothing cut or on top of each other, Compact that is clearly tighter, pages that stand still when
// something opens, half typed words that wait, a search that answers honestly, and a model list with one right edge.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const SID = "ses_2b7e91c04d5a";
const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then((u) => { ${js} })`);
const prefs = (p, values) => p.eval(`__mod('lib/prefs.ts').then((m) => { for (const [k, v] of Object.entries(${JSON.stringify(values)})) m.setPrefs(k, v); })`);
const rpc = (p, method, params) => p.eval(`__mod('lib/store.ts').then((m) => m.call(${JSON.stringify({ method, params })}))`);
const open = async (p, tab, ready = ".settings-body > *") => {
  await ui(p, `u.openSettings('${tab}')`);
  await p.waitFor(`document.querySelector(${JSON.stringify(ready)})`, 8000);
  await sleep(500);
};
/** Words that are cut, or that leave their box or the page; Details that starts a line anywhere but at its edge; and the
 *  small mark of a link anywhere but right after its last word. */
const CUT = `(() => {
  const body = document.querySelector('.settings-body'), odd = new Set(), range = document.createRange();
  const say = (what, words) => odd.add(what + ': ' + words.trim().replace(/\\s+/g, ' ').slice(0, 50));
  const seen = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && !e.closest('.sr-only');
  if (body.scrollWidth > body.clientWidth + 1) say('wider than the page', body.scrollWidth + ' of ' + body.clientWidth);
  for (const e of body.querySelectorAll('*')) {
    if (e.matches('svg, svg *, select, input, textarea') || !e.textContent.trim() || !seen(e)) continue;
    if (/hidden|clip/.test(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1) say('cut', e.textContent);
  }
  const words = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let n; (n = words.nextNode()); ) {
    const e = n.parentElement;
    if (!n.textContent.trim() || e.closest('svg, select, textarea') || !seen(e)) continue;
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect(), box = (e.closest('button, .kpi, td, th, .card') ?? body).getBoundingClientRect();
    if (r.right > box.right + 1 || r.left < box.left - 1) say('outside its box', n.textContent);
  }
  for (const e of body.querySelectorAll('.setting-disclose')) {
    if (!seen(e)) continue;
    const help = e.closest('.setting-help'), at = e.getBoundingClientRect(), before = [...help?.firstElementChild?.getClientRects() ?? []].pop();
    if (before && at.top >= before.bottom - 2 && Math.abs(at.left - help.getBoundingClientRect().left) > 1) say('indented', e.getAttribute('aria-label'));
  }
  for (const e of body.querySelectorAll('.setting-pick')) {
    const value = e.querySelector('.setting-help').getBoundingClientRect(), first = e.querySelector('.picks').firstElementChild.getBoundingClientRect();
    if (value.right > first.left + 1 && value.bottom > first.top && value.top < first.bottom) say('under its choices', e.querySelector('.setting-text').textContent);
  }
  for (const e of body.querySelectorAll('.link-btn')) {
    const mark = [...e.childNodes].filter((n) => n.nodeType === 1 || n.textContent.trim()).pop();
    if (!seen(e) || mark?.nodeName !== 'svg') continue;
    range.setStartBefore(e.firstChild); range.setEndBefore(mark);
    const last = [...range.getClientRects()].filter((r) => r.width).pop(), at = mark.getBoundingClientRect();
    if (at.left - last.right > 8 || at.top > last.bottom || at.bottom < last.top) say('its mark stands apart', e.textContent);
  }
  return [...odd].slice(0, 5);
})()`;
/** Headings with nothing under them: the next words on the page are another heading's, or there are none. */
const BARE = `(() => {
  const words = document.createTreeWalker(document.querySelector('.settings-body'), NodeFilter.SHOW_TEXT), bare = [];
  let last = null;
  for (let n; (n = words.nextNode()); ) {
    const e = n.parentElement, heading = e.closest('.setting-scope, h4.section-title');
    if (!n.textContent.trim() || !e.getClientRects().length || (!heading && e.closest('.setting-head'))) continue;
    if (last && heading && heading !== last) bare.push(last.textContent);
    last = heading;
  }
  return last ? [...bare, last.textContent] : bare;
})()`;
/** Everything on the page that unfolds. */
const unfold = async (p) => {
  await p.eval(`document.querySelectorAll('.settings-body :is(.disclosure, .setting-disclose)[aria-expanded=false], .settings-body details:not([open]) > summary').forEach((e) => e.click())`);
  await sleep(350);
};
/** A part that goes wrong is one red line, and the others still say what they found (Settings doesn't stay open over them). */
const part = async (p, name, fn) => {
  try {
    await fn();
  } catch (e) {
    check(false, `${name}: ${String(e?.message ?? e).split("\n")[0]}`);
    await ui(p, "u.setSettingsTab(null)").catch(() => {});
    await sleep(350);
  }
};
const PAGES = ["appearance", "notifications", "models", "usage", "safety", "commands", "secrets", "memory", "web", "devices", "activity", "connection", "updates", "help"];
const DEVICES = [["desktop", 1440, 900, false, "dark"], ["cover", 344, 882, true, "light"], ["fold", 693, 769, true, "dark"]];

run(async () => {
  for (const [label, w, h, touch, theme] of DEVICES) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await signIn(p, `Look ${label}`);
    await p.theme(theme);

    await part(p, `${label}: text size`, async () => {
      await open(p, "appearance", "#look-text-size .pick-size");
      const sizes = await p.eval(`[...document.querySelectorAll('#look-text-size .pick-size')].map((b) => b.getAttribute('aria-label'))`);
      check(sizes.join() === "Small,Normal,Large,Larger,Largest" && !(await p.eval(`!!document.querySelector('.settings-body input[type=range]')`)), `${label}: five text sizes to tap, and nothing a swipe over the page could change`, sizes);
      const top = `document.querySelector('#look-text-size .pick-size[aria-label="Largest"]').getBoundingClientRect().top`;
      const before = await p.eval(top);
      await p.click('#look-text-size .pick-size[aria-label="Largest"]');
      await sleep(400);
      const size = await p.eval(`({ root: parseFloat(getComputedStyle(document.documentElement).fontSize), top: ${top}, chosen: document.querySelector('#look-text-size [aria-checked=true]').getAttribute('aria-label') })`);
      check(size.root === 22 && size.chosen === "Largest", `${label}: the largest is 22 px, for the whole app`, size);
      check(Math.abs(size.top - before) <= 2, `${label}: the sizes stay under the finger that changes them`, { before, after: size.top });
      await p.shot(`${SHOTS}/look-largest-appearance-${label}.png`);
    });

    await part(p, `${label}: the largest text on every page`, async () => {
      const odd = {};
      for (const tab of PAGES) {
        await open(p, tab);
        await unfold(p);
        const at = await p.eval(CUT);
        if (at.length) odd[tab] = at;
      }
      check(!Object.keys(odd).length, `${label}: with the largest text no words are cut, leave their box or make a page wider`, odd);
      // Beside the page (on a phone the list is a page of its own).
      const room = await p.eval(`[...document.querySelectorAll('.settings-nav .settings-tab')].filter((e) => e.getClientRects().length).map((e) => {
        const words = new Range(); words.selectNodeContents(e.querySelector('.settings-tab-label'));
        return Math.round(e.getBoundingClientRect().right - words.getBoundingClientRect().right);
      })`);
      if (w >= 640) check(room.length >= 10 && Math.min(...room) >= 8, `${label}: …and every page's name keeps clear of the end of its row`, room);
      await open(p, "usage", ".usage-plot svg");
      await p.shot(`${SHOTS}/look-largest-usage-${label}.png`);
    });

    await part(p, `${label}: the largest text in the chat list`, async () => {
      await ui(p, "u.setSettingsTab(null)");
      await prefs(p, { fontSize: 22 });
      if (w < 1000) await ui(p, "u.setDrawerOpen(true)");
      await sleep(700);
      const list = await p.eval(`(() => {
        const rows = [...document.querySelectorAll('.srow-chat')].filter((e) => e.getClientRects().length).map((e) => {
          const r = e.getBoundingClientRect(), words = [...e.querySelectorAll('.srow-title, .srow-meta')].map((x) => x.getBoundingClientRect()).filter((x) => x.width);
          return { of: e.textContent.trim().slice(0, 30), top: r.top, bottom: r.bottom, first: Math.min(...words.map((x) => x.top)), last: Math.max(...words.map((x) => x.bottom)) };
        }).sort((a, b) => a.top - b.top);
        return { width: document.querySelector('.sidebar').offsetWidth, rows: rows.length, over: rows.filter((r, i) => r.first < r.top - 1 || r.last > r.bottom + 1 || (rows[i + 1] && r.last > rows[i + 1].first)) };
      })()`);
      check(list.rows >= 5 && !list.over.length, `${label}: rows of two lines have room for both`, { rows: list.rows, over: list.over.slice(0, 2) });
      if (w > 1000) check(list.width >= 380, `${label}: the sidebar grows with the text`, list.width);
      await p.shot(`${SHOTS}/look-largest-list-${label}.png`);
      if (w < 1000) await ui(p, "u.setDrawerOpen(false)");
    });

    await part(p, `${label}: the largest text in the message box`, async () => {
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${SID}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`document.querySelector('.pane.focused .composer textarea')`);
      await sleep(900);
      const box = await p.eval(`(() => {
        const t = document.querySelector('.pane.focused .composer textarea');
        t.value = 'gjpqy'; t.dispatchEvent(new Event('input', { bubbles: true }));
        const s = getComputedStyle(t);
        return new Promise((done) => setTimeout(() => done({ font: parseFloat(s.fontSize), line: parseFloat(s.lineHeight), tall: t.clientHeight, needs: t.scrollHeight }), 300));
      })()`);
      check(box.font >= 20 && box.line >= box.font * 1.3 && box.needs <= box.tall + 1, `${label}: what is typed is as large as the rest, with its whole letters`, box);
      await p.shot(`${SHOTS}/look-largest-box-${label}.png`);
      await p.eval(`(() => { const t = document.querySelector('.pane.focused .composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await prefs(p, { fontSize: 14 });
    });

    if (!touch) await part(p, `${label}: Compact`, async () => {
      const c = await wsClient("Hold");
      await c.rpc("mock_composer", { hold_step: SID });
      await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
      await c.rpc("send", { session_id: SID, content: [{ type: "text", text: "Also check the docs folder" }], delivery: "follow_up" });
      await p.waitFor(`document.querySelector('.pane.focused .qcard')`);
      const measure = async (density) => {
        await prefs(p, { density });
        await sleep(700);
        await p.shot(`${SHOTS}/look-${density}-${label}.png`);
        return p.eval(`(() => {
          const row = document.querySelector('.srow-chat').getBoundingClientRect().height, inner = document.querySelector('.pane.focused .transcript-inner');
          const mine = [...inner.querySelectorAll('.msg-user .bubble')].pop().getBoundingClientRect();
          const next = [...inner.querySelectorAll('.item')].map((e) => e.getBoundingClientRect()).find((r) => r.height && r.top >= mine.bottom - 1);
          return { row, wait: document.querySelector('.pane.focused .qcard').offsetHeight, gap: next ? next.top - mine.bottom : null, rowGap: parseFloat(getComputedStyle(inner).getPropertyValue('--gap')) };
        })()`);
      };
      const wide = await measure("comfortable"), tight = await measure("compact");
      check(tight.row <= 22.5 && tight.row <= wide.row * 0.8, `${label}: Compact shows clearly more chats`, { wide, tight });
      check(tight.wait <= 30 && tight.wait < wide.wait, `${label}: …a waiting message in one line`, { wide: wide.wait, tight: tight.wait });
      check(tight.rowGap <= wide.rowGap * 0.6 && (tight.gap === null || tight.gap <= wide.gap * 0.75), `${label}: …and about half the space between messages`, { wide, tight });
      await prefs(p, { density: "comfortable" });
      c.close();
    });

    await part(p, `${label}: pages stand still`, async () => {
      const frame = `(() => { const r = document.querySelector('.settings-head').getBoundingClientRect(), b = document.querySelector('.settings-body'); return [r.top, r.height, b.getBoundingClientRect().left, b.clientWidth].map((n) => Math.round(n * 2) / 2); })()`;
      const seen = {}, moved = [], bare = {};
      for (const tab of PAGES) {
        await open(p, tab);
        seen[tab] = (await p.eval(frame)).join();
        const over = await p.eval(BARE);
        if (over.length) bare[tab] = over;
        if (tab === "commands" && w >= 640) {
          const at = await p.eval(`[document.querySelector('.settings-back svg > *'), document.querySelector('.settings-body .card')].map((e) => e.getBoundingClientRect().left)`);
          check(Math.abs(at[0] - at[1]) <= 2, `${label}: the arrow back stands on the page's left edge`, at);
        }
        await unfold(p);
        if ((await p.eval(frame)).join() !== seen[tab]) moved.push(`${tab}: ${seen[tab]} → ${(await p.eval(frame)).join()}`);
      }
      check(new Set(Object.values(seen)).size === 1, `${label}: every page has the same header and the same width`, seen);
      check(!moved.length, `${label}: nothing on a page moves sideways when something opens`, moved);
      check(!Object.keys(bare).length, `${label}: no heading stands over nothing`, bare);
    });

    await part(p, `${label}: a page comes whole`, async () => {
      // What is asked last is answered first, as it happens over a slow line: the worst order for what stands above.
      await p.eval(`__mod('lib/backend.ts').then(({ backend }) => {
        const call = backend.call;
        let asked = 0;
        window.slowly = () => { asked = 0; backend.call = async function (req, ...rest) {
          const wait = Math.max(60, 560 - 90 * asked++), r = await call.call(this, req, ...rest);
          await new Promise((d) => setTimeout(d, wait));
          return r;
        }; };
        window.fastAgain = () => { backend.call = call; };
      })`);
      const moved = {};
      for (const tab of PAGES) {
        await ui(p, "u.setSettingsTab(null)");
        await sleep(350);
        await p.eval("window.slowly()");
        await ui(p, `u.openSettings('${tab}')`);
        const jumps = await p.eval(`new Promise((done) => {
          const at = new Map(), jumps = new Map(), since = performance.now();
          // Where it lies in the layout: the dialog as a whole rises a little when it opens, and that is no jump.
          const lies = (e) => { let y = 0; for (let x = e; x; x = x.offsetParent) y += x.offsetTop; return y; };
          const look = () => {
            const body = document.querySelector('.settings-body');
            for (const e of body?.querySelectorAll('.settings-page :is(.setting-scope, .setting-title, .setting-help, .provider-name, .page-row, .disclosure, button, input, select, textarea)') ?? []) {
              const top = lies(e), was = at.get(e);
              if (!e.offsetHeight || !e.checkVisibility({ visibilityProperty: true })) at.delete(e);
              else {
                if (was !== undefined && Math.abs(top - was) > 2) jumps.set(e.textContent.trim().slice(0, 40) || e.getAttribute('aria-label') || e.className, was + ' → ' + top);
                at.set(e, top);
              }
            }
            if (performance.now() - since < 1500) return requestAnimationFrame(look);
            window.fastAgain();
            done([...jumps].slice(0, 4).map((j) => j.join(': ')).concat(at.size ? [] : ['nothing came']));
          };
          look();
        })`);
        if (jumps.length) moved[tab] = jumps;
      }
      check(!Object.keys(moved).length, `${label}: nothing that is there is pushed away by what comes after it`, moved);
    });

    await part(p, `${label}: half typed words wait`, async () => {
      await ui(p, "u.setSettingsTab(null)");
      await open(p, "memory", '.profile-shelf[data-shelf="personal"] .disclosure');
      await p.eval(`(() => { const d = document.querySelector('.profile-shelf[data-shelf="personal"] .disclosure'); if (d.getAttribute('aria-expanded') !== 'true') d.click(); })()`);
      await p.waitFor(`document.querySelector('.profile-shelf[data-shelf="personal"] .shelf-actions button')`);
      await p.clickText('.profile-shelf[data-shelf="personal"] .shelf-actions button', "Add");
      await p.type("Waters the beds on");
      await open(p, "usage");
      check(!(await p.eval(`[...document.querySelectorAll('.settings-body .kept-form')].some((e) => e.getClientRects().length)`)), `${label}: another page shows nothing of it`);
      await open(p, "memory", '.profile-shelf[data-shelf="personal"] .disclosure');
      check((await p.eval(`document.querySelector('.kept-form textarea')?.value`)) === "Waters the beds on", `${label}: half typed words are still there after a look at another page`);
      await ui(p, "u.setSettingsTab(null)");
      await sleep(400);
      await open(p, "memory", '.profile-shelf[data-shelf="personal"] .disclosure');
      check(!(await p.eval(`!!document.querySelector('.kept-form')`)), `${label}: …and gone once Settings was closed`);
      await ui(p, "u.setSettingsTab(null)");
    });

    if (label !== "fold") await part(p, `${label}: the search is honest`, async () => {
      await rpc(p, "set_memory", { target: "personal", content: "Birthday is in March." });
      await ui(p, "u.openSettings()");
      await p.waitFor(`document.querySelector('.settings-search input')`);
      const find = async (words) => {
        await p.eval(`(() => { const i = document.querySelector('.settings-search input'); i.value = ${JSON.stringify(words)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await p.waitFor(`!/Looking for settings/.test(document.querySelector('.settings-query')?.textContent ?? 'Looking for settings')`, 6000);
        await sleep(150);
        return p.eval(`({ says: document.querySelector('.settings-none')?.textContent ?? '', rows: [...document.querySelectorAll('.settings-query button')].map((b) => b.dataset.settingResult ?? b.dataset.tab) })`);
      };
      const missing = { sound: /own settings/, font: /can't be changed/, language: /English only/, backup: /no backups/, "delete everything": /Nothing deletes everything/ };
      for (const [words, honest] of Object.entries(missing)) {
        const r = await find(words);
        check(honest.test(r.says) && !/Nothing found/.test(r.says), `${label}: “${words}” is answered in one honest line`, r);
      }
      for (const [words, id] of [["text size", "look-text-size"], ["dark", "look-theme"], ["birthday", "kept-personal-0"], ["hide passwords", "keep-out"]]) {
        await find(words);
        await p.waitFor(`document.querySelector('.settings-query [data-setting-result="${id}"]')`, 4000).catch(() => {});
        const r = await find(words);
        check(r.rows[0] === id && !r.says, `${label}: “${words}” leads to its row, with no word about nothing`, r);
      }
      await p.shot(`${SHOTS}/look-search-${label}.png`);
      await ui(p, "u.setSettingsTab(null)");
    });

    if (label !== "fold") await part(p, `${label}: accounts and helpers`, async () => {
      // Nobody signed in to ChatGPT and no chat uses it: it is offered, not listed as one that lost its sign-in.
      await p.eval(`__mod('lib/store.ts').then((m) => { m.setState('providers', (x) => x.id === 'openai-codex', 'authenticated', false); for (const [id, s] of Object.entries(m.state.sessions)) if (s.info.model?.provider === 'openai-codex') m.setState('sessions', id, 'info', 'model', undefined); })`);
      await open(p, "models", ".models-connected .provider-name");
      const names = await p.eval(`[...document.querySelectorAll('.models-connected .provider-name')].map((e) => e.textContent.trim())`);
      check(names.length > 0 && !names.some((n) => /ChatGPT/.test(n)), `${label}: a ChatGPT nobody uses isn't in the list of accounts`, names);
      if (!(await p.eval(`!!document.querySelector('.models-connect .connect-card-btn')`))) await p.click(".models-connected .setting-head .btn");
      await p.waitFor(`document.querySelector('.models-connect .connect-card-btn')`);
      check(await p.eval(`[...document.querySelectorAll('.models-connect .cc-title')].some((e) => /ChatGPT/.test(e.textContent))`), `${label}: …but offered where accounts are connected`);
      await p.clickText(".advanced-block .disclosure", "Helpers by default");
      await p.waitFor(`document.querySelector('#helpers-by-default [role=switch]')`);
      const usual = (await rpc(p, "get_helpers", {})).default;
      await p.click("#helpers-by-default [role=switch]");
      await p.waitFor(`document.querySelector('#helpers-by-default [role=switch]').getAttribute('aria-checked') === 'false'`);
      check((await rpc(p, "get_helpers", {})).at_once === 0 && !(await p.eval(`!!document.querySelector('.helpers-card .hl-num')`)), `${label}: helpers have a switch, and off shows no numbers`);
      await p.waitFor(`!document.querySelector('#helpers-by-default [role=switch][aria-busy=true]')`);
      await p.click("#helpers-by-default [role=switch]");
      await p.waitFor(`document.querySelectorAll('.helpers-card .hl-num').length === 3`);
      check((await rpc(p, "get_helpers", {})).at_once === usual, `${label}: …and on starts with the server's usual number`, usual);
      await ui(p, "u.setSettingsTab(null)");
    });

    await part(p, `${label}: the model list`, async () => {
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() }))`);
      await p.waitFor(`document.querySelector('.pane.focused .pane-head')?.textContent.includes('/healthz')`, 8000);
      await sleep(500);
      const direct = await p.eval(`(() => { const b = [...document.querySelectorAll('.pane.focused .model-chip, .pane.focused .model-sub')].find((e) => e.offsetParent); b?.click(); return !!b; })()`);
      if (!direct) {
        await p.click(".pane.focused .title-menu");
        await p.waitFor(`document.querySelector('.tile-opts .opt-model')`, 3000);
        await p.click(".tile-opts .opt-model");
      }
      await p.waitFor(`document.querySelector('.pop-model .model-group-toggle')`, 4000);
      await sleep(500);
      const menu = await p.eval(`(() => {
        const pop = document.querySelector('.pop-model'), seen = (e) => e.getClientRects().length > 0, words = document.createRange();
        const end = (e) => { words.selectNodeContents(e); return Math.round(words.getBoundingClientRect().right); };
        const drawn = (svg) => Math.round(Math.max(...[...svg.children].map((x) => x.getBoundingClientRect().right)));
        return { sideways: [pop, ...pop.querySelectorAll('*')].filter((e) => /auto|scroll/.test(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1).map((e) => e.className),
          ends: [...new Set([...[...pop.querySelectorAll('.model-group-head .link-btn')].filter(seen).map(end), ...[...pop.querySelectorAll('.model-fact-toggle svg, .model-refresh svg')].filter(seen).map(drawn)])], thinking: [...pop.querySelectorAll('.think-name')].filter(seen).map((e) => e.textContent).join() };
      })()`);
      check(!menu.sideways.length, `${label}: the model list doesn't scroll sideways`, menu);
      check(menu.ends.length > 0 && Math.max(...menu.ends) - Math.min(...menu.ends) <= 2, `${label}: “Sign in”, the (i) signs and the refresh sign end at one edge`, menu.ends);
      check(menu.thinking === "Thinking", `${label}: the levels have their name`, menu.thinking);
      await p.shot(`${SHOTS}/look-models-${label}.png`);
      await p.key("Escape", "Escape", 0, 27);
      await sleep(300);
    });

    if (label === "desktop") await part(p, `${label}: Usage says what it knows`, async () => {
      const row = (id) => p.eval(`(() => { const e = [...document.querySelectorAll('.usage-table-models tbody tr')].find((r) => r.querySelector('.usage-model-provider').textContent === ${JSON.stringify(id)}); return e ? e.lastElementChild.textContent.trim() : null; })()`);
      const provider = (id, values) => p.eval(`__mod('lib/store.ts').then((m) => m.setState('providers', ${values ? `(x) => x.id === '${id}', ${JSON.stringify(values)}` : `m.state.providers.filter((x) => x.id !== '${id}')`}))`);
      const names = await p.eval(`__mod('lib/store.ts').then((m) => Object.fromEntries(m.state.providers.map((x) => [x.id, x.name])))`);
      await open(p, "usage", ".usage-table-models tbody tr");
      check((await row(names.local)) === "Free", `${label}: a model at home is free`, await row(names.local));
      await provider("local", { base_url: "https://models.example.com/v1" });
      await sleep(200);
      check((await row(names.local)) !== null && (await row(names.local)) !== "Free", `${label}: …one on the internet isn't called that`, await row(names.local));
      await provider("openai-codex");
      await sleep(200);
      check((await row("ChatGPT (subscription)")) !== null && (await row("openai-codex")) === null, `${label}: a subscription keeps its name when its account is gone`);
      await ui(p, "u.setSettingsTab(null)");
      await p.eval(`__mod('lib/store.ts').then((m) => m.refreshProviders())`);
    });

    await part(p, `${label}: Connection`, async () => {
      await open(p, "connection", "#home-network");
      // A port of its own, given at the start: nobody moved the switch, so there is nothing to restart for.
      await rpc(p, "set_server_bind", { bind: "127.0.0.1:7999" });
      await ui(p, "u.setSettingsTab(null)");
      await open(p, "connection", "#home-network");
      const again = `/starts? (it )?again|restart/i.test(document.querySelector('#home-network').innerText)`;
      check(!(await p.eval(again)), `${label}: no word about a restart while the switch wasn't moved`, await p.eval(`document.querySelector('.lan-toggle').innerText`));
      await p.click("#home-network [role=switch]");
      await p.waitFor(again);
      check(true, `${label}: …and one line once the switch was moved`);
      await p.waitFor(`!document.querySelector('#home-network [role=switch][aria-busy=true]')`);
      await p.click("#home-network [role=switch]");
      await p.waitFor(`!(${again})`);
      check(true, `${label}: …which goes when it is moved back`);
    });

    check(p.errors.length === 0, `${label}: no browser errors`, p.errors);
    await p.close();
  }
  finish();
});
