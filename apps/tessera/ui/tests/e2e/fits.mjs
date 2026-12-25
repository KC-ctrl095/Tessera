// A chat fits the model it is on (engine/fit.rs): the meter belongs to the new model at once, a chat too
// long for a model on an own server says "Making room…" and is ready, a hosted one waits for the next
// message, and nothing advises anything. A hosted model used below its window has one action for all of it.
// Settings → Models: "Room for the chat" and "Longest reply" (own servers) per model; a refused size goes
// back. SIZES=cover,desktop THEMES=dark run some.
import { SHOTS, check, device, finish, mock, optionsPage, run, signIn, sleep } from "./cdp.mjs";

const q = JSON.stringify;
const el = (s) => `document.querySelector(${q(s)})`;
const rpc = (p, method, params) => p.eval(`__mod('lib/store.ts').then((m) => m.call(${q({ method, params })}))`);
const until = (p, expr, ms = 5000) => p.waitFor(expr, ms).then(() => true, () => false);
const HOSTED = { provider: "anthropic", model: "claude-sonnet-5-5" };
const OWN = { provider: "local", model: "qwen3-32b" };
const OTHER = { provider: "openrouter", model: "deepseek/deepseek-v3.2" };
const OPTS = ".tile-opts";
const ROW = el(`${OPTS} .opt-room`), FACTS = el(`${OPTS} .opt-facts`);
/** What the menu's own line about the room says, and what it offers. */
const line = (p) =>
  p.eval(`(() => { const l = ${ROW}; return l && { text: [...l.querySelectorAll('.menu-label, .menu-desc, .opt-line-value')].map((e) => e.textContent).join(': '), buttons: [...l.querySelectorAll('.opt-do')].map((b) => b.textContent + (b.disabled ? ' (off)' : '')) }; })()`);
/** The page behind it: its numbers, and the rows to press. */
const facts = (p) =>
  p.eval(`(() => { const d = ${el(`${OPTS} .opt-facts`)}; return d && { text: [...d.querySelectorAll('dt')].map((e) => e.textContent + ' ' + e.nextElementSibling.textContent).join(', '), rows: [...document.querySelectorAll('${OPTS} .act-btn .menu-label')].map((e) => e.textContent) }; })()`);
const box = (p) =>
  p.eval(`(() => {
    const l = ${ROW}, r = l.getBoundingClientRect(), hint = l.querySelector('.menu-desc').getBoundingClientRect(), touch = matchMedia('(pointer: coarse)').matches;
    const b = [...l.querySelectorAll('button')].map((x) => x.getBoundingClientRect());
    const hits = [...l.querySelectorAll('button')].map((x) => { const y = x.getBoundingClientRect(); return x.contains(document.elementFromPoint(y.left + y.width / 2, y.top + y.height / 2)); });
    return { inside: b.every((x) => x.left >= r.left && x.right <= innerWidth && x.width > 0), clear: b[1].left >= hint.right - 0.5,
      apart: b[1].left >= b[0].right - 0.5, tall: !touch || b.every((x) => x.height >= 44), hits: hits.every(Boolean),
      hint: [Math.round(hint.width), Math.round(hint.height)], b: b.map((x) => [x.left, x.top, x.width, x.height].map(Math.round)) };
  })()`);
async function options(p) {
  if (!(await p.eval(`!!${el(OPTS)}`))) {
    await p.eval(`[...document.querySelectorAll('.pane.focused .opts-btn, .pane.focused .title-menu')].find((b) => b.offsetParent).click()`);
    await p.waitFor(el(`${OPTS} [data-page="room"]`));
  }
}
const close = async (p) => {
  await p.key("Escape", "Escape", 0, 27);
  await until(p, `!${el(OPTS)}`);
};
const pick = (p, sid, model) => rpc(p, "update_session", { session_id: sid, model });

const card = (name) =>
  `[...document.querySelectorAll('.settings-body .card.provider')].find((c) => c.querySelector('.provider-name')?.firstChild?.textContent.trim() === ${q(name)})`;
const size = (label, model) => `document.querySelector('.settings-body select[aria-label=${q(`${label} for ${model}`)}]')`;
const shown = (p, label, model) => p.eval(`(() => { const s = ${size(label, model)}; return s && { value: s.value, text: s.selectedOptions[0].textContent, all: [...s.options].map((o) => o.textContent) }; })()`);
const choose = (p, label, model, value) =>
  p.eval(`(() => { const s = ${size(label, model)}; s.value = ${q(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
const room = async (p, ref) => (await rpc(p, "list_providers", { refresh: false })).find((x) => x.id === ref.provider).models.find((m) => m.id === ref.model).room;

const SIZES = { cover: [344, 882, true, 2.625], phone: [412, 915, true, 2.625], fold: [693, 769, true, 2], foldw: [769, 693, true, 2], tablet: [1316, 822, true, 1], desktop: [1440, 900, false, 1], wide: [1920, 1080, false, 1] };

run(async () => {
  for (const name of (process.env.SIZES ?? "cover,phone,fold,desktop").split(",")) {
    const [w, h, touch, dpr] = SIZES[name];
    for (const theme of (process.env.THEMES ?? "dark,light").split(",")) {
      const tag = `${name}-${theme}`;
      console.log(`— ${tag}`);
      await mock("/__mock/reset");
      const p = await device();
      const shot = async (what) => {
        await sleep(300);
        await p.shot(`${SHOTS}/fits-${what}-${tag}.png`);
      };
      try {
        await p.viewport(w, h, touch, dpr);
        await signIn(p, `Fits ${tag}`);
        await p.theme(theme);
        const chat = await rpc(p, "mock_session", {
          title: "Kitchen plans", model: HOSTED, tokens: 250_000, compactions: 3, fit_delay: 900, fit_took: 60_000,
          entries: [{ kind: "user", text: "Where should the sink go?" }, { kind: "assistant", text: "Under the window, with the dishwasher on its left." }],
        });
        const beside = await rpc(p, "mock_session", { title: "Garden", model: HOSTED, tokens: 9_000 });
        const two = name === "fold" || name === "foldw" || name === "wide";
        await p.eval(`__mod('lib/workspace.ts').then(async (m) => { const first = m.workspace.focused(); await m.openSession(${q(chat.id)}, { pane: first }); ${two ? "m.newChat({ beside: true }); m.focusPane(first);" : ""} })`);
        await p.waitFor(`${el(".pane.focused .msg-user")}`);
        await sleep(400);

        // ── a hosted model used below its window, nearly full: a word, one action, and the numbers behind it ──
        await options(p);
        let l = await line(p);
        check(l.text === "Nearly full: Older parts get shortened" && l.buttons.join() === "Make room", `${tag}: the menu says in a word that it is nearly full, and offers one action`, l);
        let b = await box(p);
        check(b.inside && b.clear && b.apart && b.tall && b.hits, `${tag}: the line and its action fit side by side`, b);
        check(!(await p.eval(`${el(".pane.focused .pane-head")}.querySelector('.ctx-warn, .ctx-ring')`)), `${tag}: nothing in the header about it: the chat goes on by itself`);
        await shot("room");
        await optionsPage(p, "room");
        let f = await facts(p);
        check(f.text.startsWith("Left 5% of 262k tokens, Shortened 3 times") && f.rows.join() === "Use all 1M", `${tag}: the page behind it has the numbers, and all of the model's window`, f);
        await shot("room-page");
        await p.clickText(`${OPTS} .act-btn`, "Use all 1M");
        check(await until(p, `${FACTS}?.textContent.includes('75% of 1M')`), `${tag}: the chat has all of it at once`, await facts(p));
        check(await until(p, `!${el(`${OPTS} .act-btn`)}`), `${tag}: with all of it in use there is nothing left to offer`);
        check((await room(p, HOSTED)).set === 0 && (await rpc(p, "get_session", { session_id: beside.id })).info.context.window === 1_000_000, `${tag}: it is the model's setting, for its other chats too`);
        await p.click(`${OPTS} .opt-back`);
        l = await line(p);
        check(l.text === "How full this chat is: 25%" && !l.buttons.length, `${tag}: now there is plenty: how much of it is used, and nothing to do`, l);
        await shot("room-all");
        await rpc(p, "set_model_room", HOSTED);
        check(await until(p, `${ROW}?.textContent.includes('Nearly full')`), `${tag}: automatic again, the open menu follows`, await line(p));
        await close(p);

        // ── with less than half of its room used nothing more is offered: Settings has the choice ──
        const open = (id) => p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${q(id)}, { pane: m.workspace.focused() }))`);
        await open(beside.id);
        await sleep(400);
        await options(p);
        l = await line(p);
        await optionsPage(p, "room");
        f = await facts(p);
        check(/^How full this chat is: [34]%$/.test(l.text) && !l.buttons.length && /^Left 9[67]% of 262k tokens$/.test(f.text) && !f.rows.length, `${tag}: with little of it used there is nothing to do, and all of the window isn't offered here`, { l, f });
        await close(p);
        await open(chat.id);
        await sleep(400);

        // ── to a model on an own server the chat doesn't fit ──
        const before = await p.eval(`document.querySelectorAll('.pane.focused .notice, .toast').length`);
        await pick(p, chat.id, OWN);
        await options(p);
        await optionsPage(p, "room");
        f = await facts(p);
        check(/^Left About 0% of 131k tokens/.test(f.text) && !f.text.includes("Shortened"), `${tag}: the numbers are the new model's at once, its shortenings counted from none`, f);
        check(await until(p, `${FACTS}?.textContent.includes('Making room…')`), `${tag}: it makes room by itself`, await facts(p));
        await p.click(`${OPTS} .opt-back`);
        l = await line(p);
        check(l.text === "Making room…" && l.buttons.join() === "Make room (off)", `${tag}: the menu says so, with nothing to press meanwhile`, l);
        await shot("making-room");
        await close(p);
        check((await p.eval(`document.querySelectorAll('.pane.focused .notice, .toast').length`)) === before, `${tag}: no notice and no message about it`);

        // ── ready ──
        await rpc(p, "mock_session", { title: "Timing", fit_delay: 300, fit_took: 300 });
        await pick(p, chat.id, OWN);
        await options(p);
        check(await until(p, `${ROW}?.textContent === 'How full this chat is22%'`), `${tag}: then there is plenty of room`, await line(p));
        await optionsPage(p, "room");
        f = await facts(p);
        check(f.text.startsWith("Left About 78% of 131k tokens"), `${tag}: …and the page says how much`, f);
        await shot("ready");
        await close(p);

        // ── to a hosted model it doesn't fit: nothing is asked of it before the next message ──
        await pick(p, chat.id, OTHER);
        await options(p);
        await sleep(900);
        l = await line(p);
        await optionsPage(p, "room");
        f = await facts(p);
        check(l.text === "Nearly full: Older parts get shortened" && l.buttons.join() === "Make room" && f.text.startsWith("Left About 0% of 164k tokens"), `${tag}: a hosted model only shows that it is full`, { l, f });
        await close(p);

        // ── Settings → Models: two choices per model ──
        await p.eval(`__mod('lib/ui.ts').then((m) => m.openSettings('providers'))`);
        await p.waitFor(`${card("Anthropic")} && ${card("llama.cpp (local)")}`);
        for (const c of ["Anthropic", "llama.cpp (local)"]) await p.eval(`${card(c)}.querySelector('.provider-actions button[aria-expanded="false"]')?.click()`);
        await p.waitFor(size("Longest reply", "Qwen3 32B"));
        const ROOM = "Room for the chat", REPLY = "Longest reply", SONNET = "Claude Sonnet 5.5", QWEN = "Qwen3 32B";
        let s = await shown(p, ROOM, SONNET);
        check(s.value === "" && s.all.join() === "Automatic (262k),32k,64k,128k,512k,All of it (1M)", `${tag}: the room a hosted model gives a chat`, s);
        check(!(await shown(p, REPLY, SONNET)), `${tag}: its service decides how long its replies are`);
        s = await shown(p, ROOM, QWEN);
        check(s.all.join() === "Automatic (131k),32k,64k", `${tag}: an own server is used whole; less is a choice`, s);
        s = await shown(p, REPLY, QWEN);
        check(s.all.join() === "Automatic (32.8k),4k,8k,16k,64k", `${tag}: and it takes a longest reply`, s);
        await choose(p, ROOM, SONNET, "0");
        check(await until(p, `${size(ROOM, SONNET)}.selectedOptions[0].textContent === 'All of it (1M)'`) && (await room(p, HOSTED)).tokens === 1_000_000, `${tag}: a choice is saved and shown`);
        await choose(p, ROOM, SONNET, "");
        check(await until(p, `${size(ROOM, SONNET)}.value === ''`) && (await room(p, HOSTED)).set === undefined, `${tag}: Automatic clears it`);
        await choose(p, REPLY, QWEN, "64000");
        await sleep(250);
        check((await shown(p, REPLY, QWEN)).value === "64000" && (await room(p, OWN)).reply.set === 64_000, `${tag}: the longest reply is saved`);
        for (const [name, what] of [["Anthropic", "settings-hosted"], ["llama.cpp (local)", "settings-own"]]) {
          const fit = await p.eval(`(() => {
            const c = ${card(name)}, touch = matchMedia('(pointer: coarse)').matches;
            c.querySelector('.model-list').scrollIntoView({ block: 'center' });
            const all = [...c.querySelectorAll('.model-small')].map((l) => ({ l: l.getBoundingClientRect(), n: l.querySelector('.model-small-name').getBoundingClientRect(), s: l.querySelector('select').getBoundingClientRect(), row: l.closest('li').getBoundingClientRect() }));
            return { rows: all.length, inside: all.every((x) => x.s.right <= x.row.right + 1 && x.l.left >= x.row.left - 1), oneLine: all.every((x) => x.n.height < 24 && x.n.right <= x.s.left), sideways: document.querySelector('.settings-body').scrollWidth - document.querySelector('.settings-body').clientWidth,
              overlap: all.some((x, i) => all.some((y, k) => k > i && x.l.left < y.l.right - 1 && y.l.left < x.l.right - 1 && x.l.top < y.l.bottom - 1 && y.l.top < x.l.bottom - 1)), low: Math.min(...all.map((x) => x.s.height)) };
          })()`);
          check(fit.inside && fit.oneLine && fit.sideways <= 1 && !fit.overlap && (!touch || fit.low >= 44), `${tag}: ${name}'s choices sit in their rows, a finger tall on touch`, fit);
          await shot(what);
        }
        // A size the server refuses.
        await p.eval(`${size(ROOM, SONNET)}.append(new Option('100', '100'))`);
        await choose(p, ROOM, SONNET, "100");
        check(await until(p, `[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('8,192'))`), `${tag}: a refused size is explained`);
        check((await shown(p, ROOM, SONNET)).value === "" && (await room(p, HOSTED)).set === undefined, `${tag}: and the choice goes back`);
        check(!p.errors.length, `${tag}: no browser errors`, p.errors);
      } finally {
        await p.close();
      }
    }
  }
  finish();
});
