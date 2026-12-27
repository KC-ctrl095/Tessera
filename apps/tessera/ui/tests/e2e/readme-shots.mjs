// The pictures of README.md and docs/ (docs/images), taken from the mock server, dark and light. Everything in them is
// made up. Not a test suite, so it isn't in run.sh's default list. Run it with `sh tests/e2e/run.sh readme-shots`
// (SCENES=chat,usage takes only those), then make them small with
// `python3 docs/images/shrink.py "$E2E_OUT/shots/readme"` from the repository root.
import path from "node:path";
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const MIN = 60_000, DAY = 86_400_000;
const MODEL = { provider: "claude-code", model: "claude-opus-5-6" }, OTHER = { provider: "openai-codex", model: "gpt-6" }, USAGE = { input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 };
const only = process.env.SCENES?.split(",");
const q = JSON.stringify;
const fence = (kind, body) => `\`\`\`${kind}\n${typeof body === "string" ? body : q(body)}\n\`\`\``;
/** A zone in which it is mid-morning now: the clock in a picture doesn't tell when or where it was taken. */
const ZONE = (() => { let far = 10 - new Date().getUTCHours(); if (far < -12) far += 24; return far ? `Etc/GMT${far > 0 ? "-" : "+"}${Math.abs(far)}` : "Etc/GMT"; })();

/** A finished chat, as the server keeps it. */
const chat = (id, title, said) => {
  const ts = Date.now() - 6 * MIN;
  return {
    info: { id, revision: 1, title, kind: "chat", cwd: "/home/demo", model: MODEL, thinking: "medium", permission: "default", status: "idle", members: [], created_at: ts, updated_at: ts + said.length * 40_000, last_seq: said.length, usage: USAGE },
    entries: said.map((text, i) => ({ seq: i + 1, ts: ts + i * 40_000, kind: i % 2 ? "assistant" : "user", content: [{ type: "text", text }], ...(i % 2 && { model: MODEL, stop: "stop", usage: USAGE }) })),
  };
};

const heating = () => chat("ses_shot_heating", "Heating costs", [
  "Did the heat pump save us anything so far?",
  `Yes: **$267 since September**, a little less than half of what the oil cost.\n\n${fence("chart", { type: "bar", title: "Heating per month", unit: "$", labels: ["September", "October", "November", "December"], series: [{ name: "Oil, last year", data: [38, 121, 204, 246] }, { name: "Heat pump", data: [21, 64, 118, 139] }] })}\n\n- November and December make most of the difference.\n- The electricity price went up in October. Without that it would be $31 more.\n\nShall I send you this every first of the month?`,
]);

const read = (file) => ["read", { path: file }, undefined, { duration_ms: 40 }], sh = (command, description, ms) => ["bash", { command, description }, undefined, { duration_ms: ms, exit_code: 0 }];
const diff = (file, lines) => ["edit", { path: file, replace: [] }, undefined, { duration_ms: 220, diff: [`--- a/${file}`, `+++ b/${file}`, "@@ -40,3 +40,5 @@", " function openAddress(cart) {", ...lines, " }"].join("\n") }];
const checkout = {
  title: "Fix the checkout page", model: OTHER, elapsed: 312_000, history: 0,
  ask: "The checkout loses the discount when somebody goes back a page. Find out why, fix it, and add a test for it.",
  turn: [
    { say: "I follow the discount from the cart to the last page first.", calls: [["grep", { pattern: "discount", path: "shop/src" }, undefined, { duration_ms: 60 }], read("shop/src/cart.ts"), read("shop/src/address.ts")] },
    { say: "Found it: the address page builds a new cart and forgets the code.", calls: [diff("shop/src/address.ts", ["-  return newCart(cart.items);", "+  const next = newCart(cart.items);", "+  next.discount = cart.discount;", "+  return next;"])] },
    { say: "The cart keeps the discount now. The new test fails without the fix and passes with it. Now I run all of them.", calls: [sh("npm test -- --all", "Run all 214 tests", 0)] },
  ],
  task: {
    goal: "Keep the discount through the whole checkout", constraints: [], decisions: [], open_questions: [], artifacts: [], notes: [], updated_at: Date.now() - 65_000,
    plan: ["Find where the discount gets lost", "Fix it", "Add a test and run all of them", "Write down what changed"].map((text, i) => ({ text, status: ["done", "done", "in_progress", "pending"][i] })),
  },
};

const height = (points, color) => `<path d="M0 120 ${points.map(([x, y]) => `L${x} ${120 - y}`).join(" ")} L600 120Z" fill="${color}" opacity=".16"/><path d="M${points.map(([x, y]) => `${x} ${120 - y}`).join(" L")}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
const TOUR = `<style>
  .days{display:grid;gap:14px}
  .day{display:grid;grid-template-columns:104px 1fr 48px;gap:14px;align-items:center}
  .day b{font-weight:600}.day small{display:block;color:var(--tessera-muted);font-size:13px;margin-top:2px}
  .day svg{width:100%;height:64px;display:block}.km{text-align:right;font-variant-numeric:tabular-nums}
</style><div class="days">${[
    ["Friday", "Lake and mill", [[0, 14], [90, 30], [180, 22], [300, 58], [400, 40], [500, 46], [600, 20]], "61 km"],
    ["Saturday", "Over the ridge", [[0, 20], [110, 52], [210, 96], [290, 112], [380, 70], [470, 84], [600, 34]], "74 km"],
    ["Sunday", "Along the river", [[0, 34], [120, 28], [240, 32], [360, 20], [480, 24], [600, 12]], "66 km"],
  ].map(([day, name, points, far], i) => `<div class="day"><div><b>${day}</b><small>${name}</small></div><svg viewBox="0 0 600 122" preserveAspectRatio="none">${height(points, `var(--tessera-c${i + 1})`)}</svg><div class="km">${far}</div></div>`).join("")}</div>`;

/** The states of the list, as the server says them. */
const list = (T) => [
  ["Clean up the photo library", { status: "awaiting_approval", now: { needs: [{ kind: "approval", what: "Delete 38 duplicates?", since: T - 4.5 * MIN }], doing: "Comparing the pictures", since: T - 20 * MIN } }],
  ["Compare insurance offers", { status: "running", now: { waits: "Waiting for 3 helpers", doing: "Starting a helper", since: T - 8.5 * MIN } }],
  ["Bike tour in June", { preview: "Three days, each with a train home." }, true],
  ["Update the website", { status: "running", now: { doing: "Moving the old pages over", far: [3, 7], since: T - 12.5 * MIN } }],
  ["Tomato seedlings", { preview: "Keep them warm until the first real leaves." }, true],
  ["Back up the laptop", { status: "error", now: { stopped: "The disk is full", helps: "Try again" } }, true],
  ["Reading list", {}],
  ["Birthday cake", {}],
];

const wide = { size: [1600, 866, false, 2] }, page = { size: [1200, 760, false, 2] }, phone = { size: [412, 915, true, 2] };
/** One page of the settings, without the list beside it and the chats behind: `tall` is how much of it. */
const settings = (tall) => ({ ...page, clip: ".settings-main", tall });
const pane = ".pane.focused";

const scenes = {
  /** One chat at work, and beside it an answer that draws what it says. */
  chat: { ...wide, go: async (h) => {
    await h.seedList(["Birthday cake"]);
    await mock("/__mock/chats", [heating()]);
    const { id } = await h.wall("seed", { id: "ses_shot_work", ...checkout });
    await h.open(id);
    await h.p.waitFor(`document.querySelector('${pane} .turn-fold.live .work-head:not([hidden])')`, 10000);
    await h.p.eval(`document.querySelector('${pane} .plan-heading').click()`);
    await h.open("ses_shot_heating", "{ beside: true }");
    await h.p.waitFor(`document.querySelector('${pane} .md-answer svg')`, 10000);
    await sleep(1500);
    check(await h.p.eval(`document.querySelectorAll('[data-pane-id]').length === 2`), "chat: two chats side by side");
  } },
  "phone-list": { ...phone, go: async (h) => {
    await h.seedList();
    await h.ui("m.setDrawerOpen(true)");
    await h.p.waitFor(`document.querySelector('.drawer-layer.open .srow')`);
    await sleep(900);
  } },
  "phone-approval": { ...phone, go: async (h) => {
    const { id } = await h.wall("seed", {
      id: "ses_shot_photos", title: "Clean up the photo library", cwd: "/home/user/Pictures", model: MODEL, elapsed: 21 * MIN, history: 0,
      ask: "Find the pictures I have twice, and keep the bigger one of each.",
      turn: [
        { say: "I compare the pictures themselves, not only their names.", calls: [sh("python3 compare.py ~/Pictures", "Compare 4,212 pictures", 1_104_000)] },
        { say: "38 pictures are there twice. The smaller ones are listed in duplicates.txt, so that you can look first.", calls: [["write", { path: "duplicates.txt", content: "" }, undefined, { duration_ms: 30 }]] },
      ],
      between: true,
    });
    await h.open(id);
    await h.wall("approve", { command: "xargs -d '\\n' rm -- < duplicates.txt", reason: "Deletes files" });
    await h.p.waitFor(`document.querySelector('${pane} .approval')`, 10000);
    await sleep(900);
  } },
  "phone-chat": { ...phone, go: (h) => h.tour() },
  visual: { size: [1200, 820, false, 2], go: (h) => h.tour() },
  updates: { ...settings(560), before: () => mock("/__mock/updates", { status: { current: "0.3.0", latest: { version: "0.3.1", date: "2027-01-15", notes: ["Chats open faster on a phone, also long ones.", "Reminders can repeat on every weekday.", "The bell says in one line whose news it is and what it wants."] }, computers: [{ id: "m1", name: "Workshop PC", version: "0.3.0", state: "ready" }] } }), go: async (h) => {
    await h.ui("m.openSettings('updates')");
    await h.p.waitFor(`document.querySelector('.update-card')`, 8000);
    await sleep(700);
  } },
  usage: { ...settings(610), before: () => mock("/__mock/reset?usage=rows"), go: async (h) => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const models = [["claude-code", "claude-opus-5-6", 9], ["claude-code", "claude-sonnet-5-6", 5], ["openai-codex", "gpt-6", 4]], rows = [];
    for (let n = 83; n >= 0; n--) for (const [k, [provider, model, many]] of models.entries()) {
      const d = new Date(Date.now() - n * DAY);
      const size = ([0, 6].includes(d.getUTCDay()) ? 0.45 : 1) * (0.5 + rnd()) * (1.6 - n / 84) * many * 1e6;
      if (rnd() >= 0.2) rows.push({ ts: d.getTime() - (k + 1) * MIN, provider, model, input: Math.round(size), output: Math.round(size / 60) });
    }
    await fetch(`${MOCK}/__mock/usage-row`, { method: "POST", headers: { "content-type": "application/json" }, body: q(rows) });
    await h.ui("m.openSettings('usage')");
    await h.p.waitFor(`document.querySelector('.usage .kpi')`, 10000);
    await sleep(1200);
  } },
  signin: { size: [960, 760, false, 2], clip: ".onb-card", around: 44, fresh: true, go: () => sleep(1500) },
  pair: { ...settings(480), go: async (h) => {
    await h.ui("m.openSettings('devices')");
    await h.p.waitFor(`document.querySelector('.dev-add-btn')`, 8000);
    await sleep(400);
    await h.p.click(".dev-add-btn");
    await h.p.clickText(".menu-item", "Connect an app");
    await sleep(1200);
  } },
};

async function one(name) {
  const s = scenes[name], [w, tall, touch, dpr] = s.size;
  await mock(`/__mock/reset${s.fresh ? "?fresh=1" : ""}`);
  await mock("/__mock/mosaics/reset");
  if (s.before) await s.before();
  const p = await device(), c = await wsClient("Kitchen tablet");
  const h = {
    p,
    rpc: async (method, params = {}) => { const r = await c.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; },
    wall: (phase, more = {}) => mock("/__mock/live-wall", { phase, ...more }),
    ui: (js) => p.eval(`__mod('lib/ui.ts').then(m => { ${js} })`),
    open: (id, how = "{ pane: m.workspace.focused() }") => p.eval(`__mod('lib/workspace.ts').then(m => { m.openSession(${q(id)}, ${how}) })`),
    /** The list with these chats alone. The last one is open. */
    seedList: async (leave = []) => {
      for (const x of await h.rpc("list_sessions", { archived: false })) if (x.kind === "chat") await h.rpc("update_session", { session_id: x.id, archived: true, pinned: false });
      const T = Date.now(), rows = list(T).filter(([title]) => !leave.includes(title)), ids = {};
      for (const [title] of [...rows].reverse()) { ids[title] = (await h.rpc("create_session", { title })).id; await h.rpc("update_session", { session_id: ids[title], title }); }
      for (const [title, , unseen] of rows) if (unseen) await h.rpc("mock_inbox", { add: { title, body: "Done.", kind: "finished", source: "chat", session_id: ids[title] } });
      await h.open(ids[rows.at(-1)[0]]);
      await p.eval(`__mod('lib/store.ts').then(m => { for (const [id, of, at] of ${q(rows.map(([title, of], i) => [ids[title], of, T - 3.5 * MIN - i * 11 * MIN]))}) m.upsertSession({ ...m.state.sessions[id].info, ...of, updated_at: at }) })`);
    },
    tour: async () => {
      await h.seedList(["Bike tour in June"]);
      const made = await mock("/__mock/draw-chat", { title: "Bike tour in June", model: MODEL, turns: [{
        q: "Plan a three-day bike tour for June. We take the train home on Sunday.",
        steps: [{ show: "tour", title: "Three days", html: TOUR }],
        answer: `Three days, 201 kilometres, and every evening ends at a station, in case it rains.\n\n${fence("visual", "{tour}")}\n\nSaturday is the hard one. If you start before nine, the climb is in the shade.\n\n| | Room for two | Train home |\n|---|---|---|\n| Friday | Mill House, $92 | every hour |\n| Saturday | Ridge Inn, $118 | until 9 PM |\n| Sunday | | 4:12 PM, bikes ride free |`,
      }] });
      await h.open(made.session.id);
      await p.waitFor(`document.querySelector('${pane} iframe')`, 15000);
      await sleep(1800);
      await p.eval(`document.querySelector('${pane} .transcript').scrollTop = 0`);
      await sleep(300);
    },
  };
  try {
    await p.viewport(w, tall, touch, dpr);
    await p.send("Emulation.setTimezoneOverride", { timezoneId: ZONE });
    await signIn(p, touch ? "Ann’s phone" : "Ann’s laptop");
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
    await p.theme("dark");
    // The devices of the pictures, not the tests'.
    for (const id of ["dev_local", "dev_fold", "dev_work", "dev_desktop"]) await h.rpc("revoke_device", { id }).catch(() => {});
    await h.rpc("device_hello", { client: "phone", version: "0.3.0", platform: "android-arm64" });
    await h.rpc("mock_devices", { add: [{ id: "dev_phone", name: "Ann’s phone", client: "phone", version: "0.3.0", platform: "android-arm64" }].filter(() => !touch) });
    await s.go(h);
    if (!touch) await p.eval("document.activeElement?.blur()");
    if (!touch) await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
    for (const theme of ["dark", "light"]) {
      await p.theme(theme);
      await sleep(700);
      const m = s.around ?? 0;
      const clip = s.clip && await p.eval(`(() => { const r = document.querySelector(${q(s.clip)}).getBoundingClientRect(); return { x: r.x - ${m}, y: r.y - ${m}, width: r.width + ${2 * m}, height: Math.min(r.height, ${s.tall ?? 9999}) + ${2 * m} }; })()`);
      await p.shot(path.join(SHOTS, "readme", `${name}-${theme}.png`), clip);
    }
    check(!p.errors.length, `${name}: no page errors`, p.errors.slice(0, 3));
  } catch (e) {
    check(false, `${name}: ${String(e).slice(0, 300)}`);
    await p.shot(path.join(SHOTS, `failed-${name}.png`)).catch(() => {});
  } finally {
    c.close();
    await p.close();
  }
}

run(async () => {
  for (const name of Object.keys(scenes)) if (!only || only.includes(name)) {
    console.log(`— ${name}`);
    await one(name);
  }
  finish();
});
