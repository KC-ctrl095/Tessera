// Settings > Appearance > "Work in chats", for this device: what an agent does between a message and its answer is hidden
// once it is done, one line, or open. Open shows every step as it comes, each command with the last lines it printed, and
// nothing that is read moves for it. With one line, a line opened while the agent works stays open for its next turns.
import path from "node:path";
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const pane = ".pane.focused", view = `${pane} .transcript`;
const SIZES = { desktop: [1440, 900, false, 1, "dark"], phone: [412, 915, true, 2.625, "light"], cover: [344, 882, true, 2.625, "dark"] };
const wall = (body) => mock("/__mock/live-wall", body);
const listing = (n) => Array.from({ length: n }, (_, i) => `bed ${i + 1} of ${n}`).join("\n");
const ran = (command, description, text) => ["bash", { command, description }, undefined, { exit_code: 0, duration_ms: 2400 }, `${text}\n[exit 0 · 2.4s]`];
const TURN = [
  { say: "I look at the list first.", calls: [["read", { path: "garden/list.md" }, undefined, { duration_ms: 300 }, "Beans and peas"]] },
  { calls: [ran("wc -l garden/list.md", "Count the lines", "12 garden/list.md")] },
  { calls: [ran("ls garden/beds", "List the beds", listing(20))] },
  { calls: [["bash", { command: "node build.mjs", description: "Build the planner" }]] },
];
const page = (p) => p.eval(`(() => {
  const all = (s) => [...document.querySelectorAll('${pane} ' + s)].filter((e) => e.getClientRects().length), v = document.querySelector('${view}').getBoundingClientRect();
  const last = all('.work-step').at(-1)?.getBoundingClientRect();
  return { lines: all('.item-fold .work-head').map((e) => e.textContent.trim()), open: all('.turn-fold.open').length, which: all('.turn-fold').map((e) => +e.classList.contains('open')).join(''), steps: all('.work-step').map((e) => e.querySelector('.step-words')?.textContent ?? e.textContent),
    tails: all('.work-step .tool-live.tail').map((e) => e.textContent.trim()), text: document.querySelector('${view}').innerText, end: !!last && last.top < v.bottom && last.bottom <= v.bottom + 1 };
})()`);
async function once(p, ok, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const at = await page(p);
    if (ok(at) || Date.now() > end) return at;
    await sleep(80);
  }
}
/** The choice in Settings, pressed like a person does, and Settings closed again. */
async function choose(p, label) {
  await p.eval(`__mod('lib/ui.ts').then((u) => { u.openSettings('appearance'); })`);
  await p.waitFor(`document.querySelector('#look-work [role=radio]')`, 8000);
  const row = await p.eval(`(() => { const all = [...document.querySelectorAll('#look-work [role=radio]')]; const at = { names: all.map((b) => b.textContent.trim()), was: all.find((b) => b.ariaChecked === 'true')?.textContent.trim(), cut: all.some((b) => b.scrollWidth > b.clientWidth + 1) }; all.find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click(); return at; })()`);
  await sleep(200);
  await p.shot(path.join(SHOTS, `work-in-chats-setting-${label.replace(" ", "-").toLowerCase()}.png`));
  await p.eval(`__mod('lib/ui.ts').then((u) => { u.setSettingsTab(null); })`);
  await sleep(500);
  return row;
}
const press = async (p, touch, sel) => {
  const last = `[...document.querySelectorAll('${pane} ${sel}')].filter((e) => e.getClientRects().length).at(-1)`;
  await p.waitFor(last);
  // (Without the reader's own wheel the chat goes on following its end.)
  const [x, y] = await p.eval(`(() => { const r = document.querySelector('${view}').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: -300 });
  await sleep(200);
  await p.eval(`${last}.scrollIntoView({ block: 'center' })`);
  await sleep(300);
  const at = await p.eval(`(() => { const r = ${last}.getBoundingClientRect(); return [r.left + Math.min(60, r.width / 2), r.top + r.height / 2]; })()`);
  await (touch ? p.tap(...at) : p.mouse(...at));
  await sleep(450);
};
/** In every frame from now on: how far \`el\` is from where it was (its own top against the view's). */
const film = (p, el) => p.eval(`(() => {
  const v = document.querySelector('${view}'), at = () => window.__el.getBoundingClientRect().top - v.getBoundingClientRect().top;
  window.__el = ${el}; const from = at(), f = window.__film = { frames: 0, moved: 0, text: window.__el.textContent.slice(0, 40) };
  window.__stop = false;
  __paints(() => { f.frames++; f.moved = Math.max(f.moved, window.__el.isConnected ? Math.abs(at() - from) : 9999); return window.__stop; });
})()`);
const filmed = (p) => p.eval(`(() => { window.__stop = true; return window.__film; })()`);

async function scene(name, size, fn) {
  const [w, h, touch, dpr, theme] = SIZES[size];
  await mock("/__mock/reset");
  const p = await device();
  try {
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `${name} ${size}`);
    await p.theme(theme);
    await fn(p, touch, `${size}: `, [w, h]);
    check(!p.errors.length, `${size}: ${name}: no page errors`, p.errors.slice(0, 2));
  } catch (e) {
    check(false, `${size}: ${name}: ${String(e?.message ?? e).split("\n")[0]}`);
  } finally {
    await p.close();
  }
}
const seeded = async (p, more = {}) => {
  const { id } = await wall({ phase: "seed", id: "ses_work_in_chats", title: "Garden planner", ask: "Build it", elapsed: 24_000, history: 2, turn: TURN, ...more });
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${pane} .work-head')`, 8000);
  await sleep(500);
};

run(async () => {
  for (const size of Object.keys(SIZES)) await scene("open", size, async (p, touch, at, [w, h]) => {
    await seeded(p);
    let now = await page(p);
    check(!now.open && !now.steps.length, `${at}at first the work is one line`, now);
    const row = await choose(p, "Open");
    check(row.names.join() === "Hidden,One line,Open" && row.was === "One line" && !row.cut, `${at}Settings has one choice of three for it`, row);
    now = await once(p, (x) => x.steps.length >= 4 && x.tails.length >= 2);
    check(now.open === 1 && now.steps.length === 4 && now.steps.at(-1) === "Build the planner", `${at}open, every step of the turn at work is there without a press`, now.steps);
    check(now.tails.join("|") === ["12 garden/list.md", listing(20).split("\n").slice(-6).join("\n")].join("|") && !/Beans and peas/.test(now.text), `${at}each command shows the last lines it printed, and nothing else shows what came back`, now.tails);

    // What it prints is there while it runs, and stays where it is when it ends.
    await wall({ phase: "print", text: "tile 1 of 9\ntile 2 of 9\n" });
    await wall({ phase: "print", text: "tile 3 of 9\n" });
    now = await once(p, (x) => /tile 3 of 9/.test(x.tails.at(-1)));
    await film(p, `[...document.querySelectorAll('${pane} .work-step .tool-live.tail')].at(-1)`);
    await wall({ phase: "call" });
    await sleep(700);
    let seen = await filmed(p);
    now = await page(p);
    check(seen.moved < 1 && seen.frames > 20 && /tile 1 of 9\ntile 2 of 9\ntile 3 of 9$/.test(now.tails.at(-1)), `${at}a command that ends keeps its lines: nothing of it moves`, { seen, tail: now.tails.at(-1) });
    await p.shot(path.join(SHOTS, `work-in-chats-open-${size}.png`));

    // More of them than the view holds: the end is followed.
    let held = true;
    for (let i = 0; i < 10; i++) {
      await wall({ phase: "step" });
      if (i % 3 === 0) await wall({ phase: "print", text: `${listing(4)}\n` });
      await sleep(260);
      const x = await page(p);
      held &&= x.end && x.open === 1;
    }
    check(held, `${at}as steps come the end is followed: the one that runs is in view`, (await page(p)).steps.slice(-3));

    // Its last lines are whole ones, a long one wrapped among them, and no place to scroll in: over them the chat scrolls.
    await wall({ phase: "call", call: ["bash", { command: "node check.mjs", description: "Check the tiles" }] });
    await wall({ phase: "print", text: `${"tile ".repeat(400)}end\n` });
    await once(p, (x) => /end$/.test(x.tails.at(-1)));
    await sleep(500);
    const box = await p.eval(`(() => {
      const e = [...document.querySelectorAll('${pane} .work-step .tool-live.tail')].at(-1), r = e.getBoundingClientRect(), words = new Range(), line = parseFloat(getComputedStyle(e).lineHeight);
      words.selectNodeContents(e);
      const tops = [...new Set([...words.getClientRects()].map((x) => Math.round(x.top)))].filter((y) => y > r.top - line && y < r.bottom);
      return { lines: (r.height - 14) / line, own: e.scrollHeight - e.clientHeight, first: Math.min(...tops.filter((y) => y >= r.top - 1)) - r.top, at: [r.left + 40, r.top + r.height / 2], top: document.querySelector('${view}').scrollTop };
    })()`);
    await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.at[0], y: box.at[1], deltaX: 0, deltaY: -120 });
    await sleep(400);
    const by = box.top - await p.eval(`document.querySelector('${view}').scrollTop`);
    check(Math.abs(box.lines - 6) < .1 && box.own <= 1 && box.first >= 6 && box.first <= 9 && Math.abs(by - 120) < 2, `${at}a command's last lines are whole, and the chat scrolls over them`, { ...box, by });

    // Further up they read on, whatever comes in under it.
    await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: w / 2, y: h / 2, deltaX: 0, deltaY: -260 });
    await sleep(500);
    await film(p, `[...document.querySelectorAll('${pane} .transcript-inner > .item')].find((e) => { const r = e.getBoundingClientRect(), v = document.querySelector('${view}').getBoundingClientRect(); return r.height && r.top >= v.top + 60; })`);
    const before = (await page(p)).steps.length;
    for (let i = 0; i < 6; i++) {
      await wall({ phase: "step" });
      if (i % 2) await wall({ phase: "print", text: `${listing(8)}\n` });
      await sleep(200);
    }
    await wall({ phase: "answer", thinking: "The beds are all there.", text: "The planner is built. ".repeat(8) });
    await sleep(500);
    await wall({ phase: "finish" });
    await once(p, (x) => /^(Worked|Done)/.test(x.lines.at(-1)));
    await sleep(500);
    seen = await filmed(p);
    now = await page(p);
    check(seen.moved < 1 && seen.frames > 60 && now.steps.length >= before + 6, `${at}what they read stays where it is while steps come and the turn ends`, { seen, before, steps: now.steps.length });
    check(now.open === 1 && /The planner is built/.test(now.text), `${at}the finished turn stays open, its answer under it`, now.lines);

    await p.reload();
    await p.waitFor(`document.querySelector('${pane} .work-head')`, 8000);
    now = await once(p, (x) => x.open === 1 && x.tails.length > 2);
    check(now.open === 1 && now.steps.length > 10 && now.tails.length > 2, `${at}so it is after a reload: this device knows it`, { lines: now.lines, steps: now.steps.length, tails: now.tails.length });
    await p.shot(path.join(SHOTS, `work-in-chats-finished-${size}.png`));

    // One of them put away stays away, and the next one comes open.
    await press(p, touch, ".item-fold .work-head");
    now = await page(p);
    check(!now.open && !now.steps.length, `${at}its line closes it`, now.lines);
    await wall({ phase: "ask", text: "And the shed?" });
    await wall({ phase: "step" });
    await wall({ phase: "step" });
    now = await once(p, (x) => x.steps.length === 2);
    check(now.open === 1 && now.steps.length === 2 && now.lines.length === 2, `${at}the next turn comes open, the one put away stays away`, now);
  });

  await scene("one line", "desktop", async (p, touch, at) => {
    await seeded(p);
    await press(p, touch, ".turn-fold.live .work-head");
    let now = await page(p);
    check(now.open === 1 && now.steps.length === 4 && now.tails.length === 0, `${at}opened by hand, a finished command keeps its output behind its line`, now);
    // (`steps`: how many stand there then, of the opened ones.)
    const next = async (text, steps) => {
      await wall({ phase: "finish" });
      await once(p, (x) => /^(Worked|Done)/.test(x.lines.at(-1)));
      await wall({ phase: "ask", text });
      await wall({ phase: "step" });
      await wall({ phase: "step" });
      return once(p, (x) => /^(Running|Reading|Searching|Using|Looking|Working|\d+ actions)/.test(x.lines.at(-1)) && x.steps.length === steps);
    };
    now = await next("And the shed?", 6);
    check(now.which === "11" && now.steps.length === 6, `${at}a line opened at work is open for the next turn too`, now);
    await press(p, touch, ".turn-fold.live .work-head");
    now = await next("And the pond?", 4);
    check(now.which === "100" && now.steps.length === 4, `${at}until they close it`, now);
    // An older one put away says nothing of the next.
    await press(p, touch, ".turn-fold.live .work-head");
    await p.eval(`document.querySelector('${pane} .turn-fold.open .work-head').click()`);
    now = await next("And the hedge?", 4);
    check(now.which === "0011", `${at}an older one that is put away changes nothing for the next`, now);
  });

  await scene("hidden", "phone", async (p, touch, at) => {
    await seeded(p);
    await choose(p, "Hidden");
    let now = await page(p);
    check(now.lines.length === 1 && !now.steps.length, `${at}hidden, a turn at work still says what it does`, now.lines);
    await wall({ phase: "finish" });
    now = await once(p, (x) => /^(Worked|Done)/.test(x.lines.at(-1)));
    check(now.lines.length === 1, `${at}its line stays for who watched it`, now.lines);
    await p.reload();
    await p.waitFor(`/really missing/.test(document.querySelector('${view}')?.innerText)`, 8000);
    now = await page(p);
    check(!now.lines.length && !now.steps.length, `${at}opened again, only what was said is on the page`, now);
    await wall({ phase: "ask", text: "And the shed?" });
    await wall({ phase: "step" });
    await wall({ phase: "finish", error: "The model refused this." });
    await sleep(500);
    await p.shot(path.join(SHOTS, "work-in-chats-hidden.png"));
    await choose(p, "One line");
    now = await once(p, (x) => x.lines.length === 2);
    check(now.lines.length === 2 && !now.steps.length, `${at}one line again, every turn has its own`, now.lines);
  });
  finish();
});
