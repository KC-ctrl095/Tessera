// One hand has drawn it: every page is measured with the same ruler. Corners are 4 px, 2 px on what is smaller
// than 20 px. A control in a form is 32 px high with a mouse and 44 px under a finger, and the field beside it is as high.
// Small words have two sizes. A page's X stands at one spot, its title on one line with it. A mark of state is one size.
// LOOK_DUMP=1 writes everything it measured to look.json. SIZES=cover,desktop THEMES=dark run some.
import fs from "node:fs";
import { SCRATCH, SHOTS, check, device, finish, menuPick, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const q = JSON.stringify;
const SIZES = {
  cover: [344, 882, true, 2.625], phone: [412, 915, true, 2.625], fold: [693, 769, true, 2], foldw: [769, 693, true, 2], tablet: [1316, 822, true, 2],
  laptop: [1366, 768, false, 1], win125: [1536, 816, false, 1.25], desktop: [1440, 900, false, 1], wide: [5000, 1400, false, 1],
};
const PAGES = ["notifications", "appearance", "models", "usage", "safety", "commands", "secrets", "memory", "web", "devices", "activity", "connection", "updates", "help"];
const ui = (p, js) => p.eval(`__mod('lib/ui.ts').then((u) => { ${js} })`);
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then((m) => { ${js} })`);
const rpc = (p, method, params) => p.eval(`__mod('lib/store.ts').then((m) => m.call(${q({ method, params })}))`);

/** What stands on the screen, in the page's own pixels. */
const RULER = `((scope) => {
  const root = document.querySelector(scope) ?? document.body, touch = matchMedia('(pointer: coarse)').matches;
  const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && getComputedStyle(e).visibility !== 'hidden' && !e.closest('.sr-only, [inert]'); };
  const name = (e) => (e.tagName.toLowerCase() + '.' + [...e.classList].slice(0, 3).join('.')).replace(/\\.$/, '');
  const clear = (c) => c === 'transparent' || /, 0\\)$/.test(c);
  const n = (v) => Math.round(v * 100) / 100;
  const corners = {}, controls = {}, text = {}, marks = {};
  const add = (to, key, e) => { (to[key] ??= { n: 0, of: (e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 26) }).n++; };
  for (const e of [root, ...root.querySelectorAll('*')]) {
    if (e.closest('svg') || !seen(e)) continue;
    const s = getComputedStyle(e), r = e.getBoundingClientRect(), small = Math.min(e.offsetWidth, e.offsetHeight) < 20;
    const line = ['Top', 'Right', 'Bottom', 'Left'].filter((x) => parseFloat(s['border' + x + 'Width']) > 0 && s['border' + x + 'Style'] !== 'none' && !clear(s['border' + x + 'Color']));
    // (What lies in the frame of a choice of a few has the frame's corner less the gap between them; a miniature of the tiles is small.)
    const inner = e.matches('.segmented button, .think-chips .think-chip, .calc-segments span, .tp-tile');
    const drawn = !inner && (!clear(s.backgroundColor) || line.length === 4 || s.boxShadow !== 'none' || /^(IMG|VIDEO|CANVAS|IFRAME)$/.test(e.tagName));
    const radii = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map((x) => s['border' + x + 'Radius']);
    if (drawn && radii.some((x) => parseFloat(x))) {
      const odd = radii.filter((x) => parseFloat(x) && x !== (small ? '2px' : '4px'));
      if (odd.length) add(corners, name(e) + ' ' + [...new Set(radii)].join(' ') + ' on ' + Math.round(r.width) + 'x' + Math.round(r.height), e);
    }
    if (e.matches('button, select, input:not([type=checkbox], [type=radio], [type=file], [type=range], [type=color]), [role=button]') && (line.length === 4 || !clear(s.backgroundColor))) add(controls, name(e) + ' ' + n(e.offsetHeight), e);
    if ([...e.childNodes].some((x) => x.nodeType === 3 && x.textContent.trim()) || e.matches('input, textarea, select')) add(text, n(parseFloat(s.fontSize)) + ' ' + name(e), e);
    // (A strip has one little square per step: a drawing, not a sign.)
    if (!e.closest('.steps-strip, .swarm-strip') && !e.children.length && !e.textContent.trim() && !clear(s.backgroundColor) && r.width >= 4 && r.width <= 12 && Math.abs(r.width - r.height) < 0.6) add(marks, name(e) + ' ' + n(r.width) + ' r' + s.borderTopLeftRadius, e);
  }
  const at = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return [n(r.left), n(r.top), n(r.width), n(r.height)]; };
  const words = (e) => { if (!e) return null; const range = new Range(); range.selectNodeContents(e); const r = range.getBoundingClientRect(); return [n(r.left), n(r.top), n(r.width), n(r.height), getComputedStyle(e).fontSize, getComputedStyle(e).fontWeight]; };
  const head = [...root.querySelectorAll('header, .modal-head')].find(seen) ?? root;
  const x = [...root.querySelectorAll('.modal-close, button[aria-label^="Close"], button[aria-label^="Back"], .reader-back')].filter(seen).slice(0, 3).map((e) => [e.getAttribute('aria-label') ?? e.textContent.trim(), ...at(e)]);
  return { touch, corners, controls, text, marks, page: at(root), title: words([...head.querySelectorAll('h1, h2, h3, .modal-title, strong')].find(seen)), x, wide: /auto|scroll/.test(getComputedStyle(root).overflowX) ? root.scrollWidth - root.clientWidth : 0 };
})`;

/** What may differ, and why. */
const FREE = {
  // Letters in a line of text, and what isn't Tessera's own drawing.
  corners: /^(kbd|code|pre)\b|\.xterm|^iframe/,
  // The number on the bell, code (it takes its size from the words around it), what a chart or an answer draws for itself.
  text: /^(kbd|code|pre|sup|sub)\b|badge|is-emoji|\.(answer|calc|diagram|status|md)-|^[a-z]+$|\.hl-|xterm/,
};
const FORMS = /^(settings|bot|channel|task|archived|mosaics|rename|confirm|computer|inbox)/;
const PLAIN = !process.env.TEXT;
/** One page against the measures: a line for everything that is off. */
function measure(tag, page, m) {
  const off = [], ctl = m.touch ? 44 : 32;
  for (const k of Object.keys(m.corners)) if (!FREE.corners.test(k)) off.push(`corner ${k}`);
  if (PLAIN) for (const [k, v] of Object.entries(m.text)) {
    const [size, name] = k.split(" ");
    if (+size < 13.9 && ![11, 12, 13].includes(+size) && !FREE.text.test(name)) off.push(`letters of ${size} px in ${name} “${v.of}”`);
  }
  if (PLAIN && FORMS.test(page)) for (const [k, v] of Object.entries(m.controls)) {
    const [name, high] = [k.slice(0, k.lastIndexOf(" ")), +k.slice(k.lastIndexOf(" ") + 1)];
    if (/^(input|select)|\.btn(?!-)/.test(name) && !/btn-(sm|xs)|icon-btn|code-input/.test(name) && Math.abs(high - ctl) > 0.6) off.push(`${name} “${v.of}” is ${high} high`);
  }
  // How something is doing: a square of 8 px. A colour's name beside a chart: the same, with the corner of small things.
  for (const k of Object.keys(m.marks)) if (/dot|\bsq\b/.test(k) && !/ 8 r0px$/.test(k) || /swatch/.test(k) && !/ 8 r2px$/.test(k)) off.push(`mark ${k}`);
  // The way out stands 28 px from the corner it is in, on every page and in every dialog.
  if (/^(settings|channel|task|archived|keys|rename|confirm|computer|inbox)/.test(page)) for (const [name, x, , wide] of m.x) {
    const far = /^Back/.test(name) ? null : m.page[0] + m.page[2] - x - wide / 2;
    if (far !== null && Math.abs(far - 28) > 1) off.push(`“${name}” is ${far.toFixed(1)} px from the edge`);
  }
  if (m.wide > 1) off.push(`${m.wide} px wider than its page`);
  check(!off.length, `${tag} ${page}: ${off.length ? off.slice(0, 12).join(" · ") + (off.length > 12 ? ` · ${off.length - 12} more` : "") : "drawn by the same hand"}`);
}

const only = (all, name) => (process.env[name] ? process.env[name].split(",") : all);
const DUMP = {};

run(async () => {
  for (const size of only(["cover", "phone", "fold", "tablet", "desktop"], "SIZES")) {
    const [w, h, touch, dpr] = SIZES[size];
    for (const theme of only([size === "phone" ? "light" : "dark"], "THEMES")) {
      const tag = `${size}-${theme}`;
      console.log(`— ${tag}`);
      await mock("/__mock/reset");
      await mock("/__mock/mosaics/reset");
      const p = await device();
      await p.viewport(w, h, touch, dpr);
      await signIn(p, `Look ${tag}`);
      await p.theme(theme);
      if (process.env.TEXT) await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('fontSize', ${process.env.TEXT}))`);
      const seen = (DUMP[tag] = {});
      const look = async (page, scope = "body", wait = 450) => {
        await sleep(wait);
        seen[page] = await p.eval(`${RULER}(${q(scope)})`);
        await p.shot(`${SHOTS}/look-${page}-${tag}.png`);
        measure(tag, page, seen[page]);
        return seen[page];
      };
      const part = async (name, fn) => {
        if (process.env.ONLY && !process.env.ONLY.split(",").includes(name)) return;
        try { await fn(); } catch (e) { check(false, `${tag} ${name}: ${String(e?.message ?? e).split("\n")[0]}`); }
      };
      const open = (id) => ws(p, `m.openSession(${q(id)}, { pane: m.workspace.focused() })`);
      const ask = async (title, text, ready, ms = 15000) => {
        const chat = await rpc(p, "create_session", { title });
        await rpc(p, "update_session", { session_id: chat.id, permission: "ask" });
        await open(chat.id);
        await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.sessions[${q(chat.id)}]?.loaded)`);
        await rpc(p, "send", { session_id: chat.id, content: [{ type: "text", text }] });
        await p.waitFor(`document.querySelector(${q(ready)})`, ms);
        return chat;
      };

      await part("start", () => look("start"));
      await part("chat", async () => {
        await open("ses_8c1f2a9d4e70");
        await p.waitFor(`document.querySelector('.pane.focused .msg-user')`);
        await look("chat", "body", 900);
      });
      await part("bots", async () => {
        const room = await p.eval(`__mod('lib/store.ts').then((m) => Object.values(m.state.sessions).map((s) => s.info).find((i) => i.kind === 'channel' && i.members.length > 2)?.id)`);
        await open(room);
        await p.waitFor(`document.querySelector('.pane.focused .item-speaker')`);
        await look("room", ".pane.focused", 900);
        const chat = await p.eval(`__mod('lib/store.ts').then((m) => m.call({ method: 'create_session', params: { title: 'Ideas', kind: 'chat', bot_id: Object.values(m.state.bots)[0].id } }))`);
        await open(chat.id);
        await rpc(p, "send", { session_id: chat.id, content: [{ type: "text", text: "Say hello" }] });
        await p.waitFor(`document.querySelector('.pane.focused .item-speaker')`, 15000);
        await look("botchat", ".pane.focused", 5000);
      });
      await part("list", async () => {
        if (w < 1000) await ui(p, "u.setDrawerOpen(true)");
        await look("list", "body", 700);
        if (w < 1000) await ui(p, "u.setDrawerOpen(false)");
        await sleep(300);
      });
      await part("approval", async () => {
        await ask("Clear the cache", "delete the build cache please", ".pane.focused .approval-actions");
        await look("approval", ".pane.focused", 700);
      });
      await part("draw", async () => {
        await ask("E-readers", "draw a comparison", ".pane.focused .ivis");
        await sleep(3500);
        await look("draw", ".pane.focused", 700);
      });
      await part("plot", async () => {
        await ask("Build times", "plot the build times", ".pane.focused .answer-visual");
        await sleep(2500);
        await look("plot", ".pane.focused", 700);
        await p.eval(`document.querySelector('.pane.focused .figure-open')?.click()`);
        await look("plot-full", ".inline-full", 700);
        await p.key("Escape", "Escape", 0, 27);
      });
      await part("calc", async () => {
        await ask("Which card", "vram", ".pane.focused .calc-body");
        await sleep(1500);
        await look("calc", ".pane.focused", 700);
      });
      await part("settings", async () => {
        await ui(p, "u.openSettings()");
        await p.waitFor(`document.querySelector('.settings-tab')`);
        await look("settings", ".settings-layout");
        for (const tab of PAGES) {
          await ui(p, `u.openSettings('${tab}')`);
          await p.waitFor(`document.querySelector('.settings-body > *')`);
          await look(`settings-${tab}`, ".settings-layout", tab === "usage" ? 1200 : 500);
        }
        await ui(p, "u.setSettingsTab(null)");
      });
      for (const [name, js, off, scope] of [
        ["bot", "u.openBotEditor(null)", "u.setBotEditor(null)", ".be-form"],
        ["channel", "u.openChannelEditor()", "u.setChannelEditor(null)", ".modal"],
        ["task", "u.openJobEditor(null)", "u.setJobEditor(null)", ".modal"],
        ["archived", "u.setArchivedOpen(true)", "u.setArchivedOpen(false)", ".modal"],
        ["keys", "u.setCheatsheetOpen(true)", "u.setCheatsheetOpen(false)", ".modal"],
        ["palette", "u.setPaletteOpen(true)", "u.setPaletteOpen(false)", ".palette"],
        ["mosaics", "return __mod('lib/mosaicsPage.ts').then((m) => m.openMosaics())", "return __mod('lib/mosaicsPage.ts').then((m) => m.closeMosaics())", ".mosaics-page"],
        ["rename", "void u.promptDialog({ title: 'Rename chat', label: 'Name', value: 'Water the plants', confirm: 'Rename' })", "document.activeElement?.blur()", ".modal"],
        ["confirm", "void u.confirmDialog({ title: 'Delete this chat?', body: 'It is gone for good.', confirm: 'Delete', danger: true })", "0", ".modal"],
        ["computer", "u.setAddServerOpen({})", "u.setAddServerOpen(false)", ".modal"],
      ]) await part(name, async () => {
        await ui(p, js);
        await p.waitFor(`document.querySelector(${q(scope)}) || document.querySelector('.modal')`, 5000);
        await look(name, `:is(${scope}):not(.sr-only)`, 600);
        await p.key("Escape", "Escape", 0, 27);
        await ui(p, off);
        await sleep(350);
      });
      await part("inbox", async () => {
        await p.eval(`__mod('components/NotificationBell.tsx').then((m) => m.openInbox())`);
        await p.waitFor(`document.querySelector('.notification-inbox')`);
        await look("inbox", ".notification-inbox", 600);
        await p.key("Escape", "Escape", 0, 27);
        await sleep(300);
      });
      // Three tiles one over the other: the greeting has little room, but some.
      if (w >= 1000) await part("low", async () => {
        await open("ses_8c1f2a9d4e70");
        await ws(p, "m.newChat({ newPane: true }); m.splitPane('bottom'); m.splitPane('bottom')");
        await look("low", "body", 900);
        const gap = await p.eval(`(() => {
          const all = [...document.querySelectorAll('.pane')].filter((e) => e.querySelector('.hero-title')).map((e) => {
            const over = [...e.querySelectorAll('.hero-title, .hero-sub')].filter((x) => x.offsetHeight).map((x) => { const r = new Range(); r.selectNodeContents(x); return r.getBoundingClientRect().bottom; });
            return Math.round(e.querySelector('.composer').getBoundingClientRect().top - Math.max(...over));
          });
          return all.length ? Math.min(...all) : null;
        })()`);
        check(gap !== null && gap >= 8, `${tag} low: the greeting keeps off the message box (${gap} px)`);
      });
      await part("menus", async () => {
        await open("ses_8c1f2a9d4e70");
        await sleep(500);
        await p.eval(`[...document.querySelectorAll('.pane.focused .opts-btn, .pane.focused .title-menu')].find((b) => b.offsetParent)?.click()`);
        await look("menu-tile", ".menu-pop, .tile-opts", 500);
        await p.key("Escape", "Escape", 0, 27);
        await sleep(250);
        await p.eval(`document.querySelector('.pane.focused .model-chip, .pane.focused .model-btn')?.click()`);
        await look("menu-model", ".menu-pop", 500);
        await p.key("Escape", "Escape", 0, 27);
      });
      await p.close();
      if (process.env.LOOK_DUMP) fs.writeFileSync(`${SCRATCH}/look.json`, JSON.stringify(DUMP));
      // The first run, and its two sign-ins.
      await mock("/__mock/reset?fresh=1&unconfigured=1");
      await mock("/__mock/claude-code?state=signed_out");
      const f = await device();
      try {
        await f.viewport(w, h, touch, dpr);
        await signIn(f, `First ${tag}`);
        await f.theme(theme);
        await f.waitFor(`document.querySelector('.setup-wizard .ai-claude .btn')`, 10000);
        await f.eval(`(window.open = () => null, 1)`);
        const first = async (page) => {
          await sleep(1200);
          seen[page] = await f.eval(`${RULER}('.setup-wizard')`);
          await f.shot(`${SHOTS}/look-${page}-${tag}.png`);
          measure(tag, page, seen[page]);
        };
        await first("setup");
        await f.eval(`document.querySelector('.ai-chatgpt .btn')?.click()`);
        await first("setup-chatgpt");
        await f.eval(`document.querySelector('.ai-chatgpt .ai-head .btn')?.click()`);
        await sleep(400);
        await f.eval(`document.querySelector('.ai-claude .btn')?.click()`);
        await sleep(1500);
        await first("setup-claude");
      } catch (e) { check(false, `${tag} setup: ${String(e?.message ?? e).split("\n")[0]}`); }
      await f.close();
      if (process.env.LOOK_DUMP) fs.writeFileSync(`${SCRATCH}/look.json`, JSON.stringify(DUMP));
    }
  }
  finish();
});
