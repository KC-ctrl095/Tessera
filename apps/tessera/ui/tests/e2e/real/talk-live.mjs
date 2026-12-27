// Saying something to a working agent with a real local model, by the clock (opt-in: a built server and dist, and a
// llama.cpp router that offers the model). Five moments of ordinary chats, three times each: after how many seconds the
// message is read, the model is asked with it (from there on the time is the model's) and the first word of the answer
// can be seen, and whether what it came into went on.
// The throwaway server can reach that one model and nothing else: all it asks goes through here, and nothing goes out
// while the router has another model loaded. A model loaded for this is unloaded again at the end.
//   TESSERA_BIN=target/debug/tessera CHROMIUM=/path/to/chrome CDP_PORT=19657 PORT=19655 E2E_OUT=/new/dir \
//     node tests/e2e/real/talk-live.mjs http://the-router:8080/v1 qwen3-32b
// TIMES=1: once each. ONLY=command,helper: only these. E2E_OUT then has times.md, and each chat as .txt, .json and .png.
// `router.mjs` is such a router with a scripted model, to try this without one.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [address = "", name] = process.argv.slice(2), router = address.replace(/(\/v1)?\/*$/, "");
const { TESSERA_BIN, E2E_OUT: OUT } = process.env;
const port = Number(process.env.PORT || 19655), base = `http://127.0.0.1:${port}`;
const no = (why) => { console.log(`Not run: ${why}.`); process.exit(2); };
const sec = (ms) => (ms === undefined ? "–" : (ms / 1000).toFixed(1));
if (!router || !name || !TESSERA_BIN || !OUT || port === 7878) no("give the router's address and the model's name, set TESSERA_BIN and E2E_OUT, and a port of its own");

// ── the router: only this model, and only while no other one is there ───
const ask = async (at, body) => (await fetch(router + at, { signal: AbortSignal.timeout(10_000), ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })).json();
/** What the router has in memory or on the way there: `ours`, the one asked for (undefined: it doesn't offer it), and any other. */
async function there() {
  const { data } = await ask("/v1/models"), state = (m) => m.status?.value ?? "loaded";
  const ours = data.find((m) => m.id === name);
  return { ours: ours && state(ours), entry: ours, others: data.filter((m) => m !== ours && state(m) !== "unloaded").map((m) => `${m.id} (${state(m)})`).join(", ") };
}
const found = await there().catch((e) => no(`${address} doesn't answer (${e.cause?.code ?? e.message})`));
if (!found.ours) no(`${address} doesn't offer ${name}`);
if (found.others) no(`${address} has another model: ${found.others}`);

let server;
/** As it was found. */
async function leave() {
  server?.kill();
  if (found.ours !== "unloaded") return;
  try { if ((await there()).ours !== "unloaded") await ask("/models/unload", { model: name }); }
  catch (e) { console.log(`${name} may still be loaded: ${e.cause?.code ?? e.message}`); }
}
for (const s of ["SIGINT", "SIGTERM"]) process.once(s, () => leave().finally(() => process.exit(1)));
const from = Date.now();
if (found.ours === "unloaded") await ask("/models/load", { model: name });
for (let now = found; now.ours === "unloaded" || now.ours === "loading"; ) {
  await sleep(500);
  now = await there();
  if (now.others || now.entry.status.failed || Date.now() - from > 15 * 60_000) { await leave(); no(now.others ? `${now.others} came in between` : `${name} doesn't load`); }
}
const loading = found.ours === "loaded" ? 0 : Date.now() - from;

/** What was asked of the model since the last chat began, and what they said in between in this one. */
let asked = [], said = "", taken = "";
const text = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"));
const door = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    const url = new URL(req.url, base), it = body ? JSON.parse(body) : {}, gone = new AbortController();
    const refuse = (code, message) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message } })); };
    res.on("close", () => gone.abort());
    try {
      const now = await there();
      if (url.pathname === "/v1/models") return res.end(JSON.stringify({ object: "list", data: [now.entry] }));
      if (!["/v1/chat/completions", "/props"].includes(url.pathname) || (it.model ?? url.searchParams.get("model")) !== name) return refuse(404, "Only this model is here.");
      if (now.others || now.ours !== "loaded" && now.ours !== "sleeping") return refuse(503, (taken = `the router has ${now.others || "unloaded it"} now`));
      // Should another one come in this moment, ours is refused: it never takes the place of one.
      url.searchParams.set("autoload", "false");
      const mine = { at: Date.now(), heard: !!said && (it.messages ?? []).some((m) => m.role === "user" && text(m).includes(said)) };
      if (it.messages) asked.push(mine);
      const answer = await fetch(router + url.pathname + url.search, { method: req.method, body: body || undefined, headers: { "content-type": "application/json" }, signal: gone.signal });
      res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
      for await (const d of answer.body) { mine.first ??= Date.now(); res.write(d); }
      mine.end = Date.now();
      res.end();
    } catch (e) {
      if (!gone.signal.aborted) console.log(`the router: ${e.cause?.code ?? e.message}`);
      res.destroy();
    }
  });
});
await new Promise((r) => door.listen(port + 1, "127.0.0.1", r));

// ── five chats ───────────────────────────────────────────────────────────
const write = (dir, files) => { for (const [file, words] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), words); } };
const months = Array.from({ length: 15 }, (_, i) => `${i < 3 ? 2025 : 2026}${String((i + 9) % 12 + 1).padStart(2, "0")}`);
const photos = months.flatMap((month, i) => Array.from({ length: 14 + (i * 7) % 13 }, (_, n) => `inbox/IMG_${month}${String(n + 3).padStart(2, "0")}_${1204 + i * 40 + n}`));
const SORT = `#!/bin/sh
# Puts the photos in inbox/ into one album a month and sets doubles aside.
# The card reader needs a moment after every month.
mkdir -p albums doubles
for month in $(ls inbox | cut -c5-10 | sort -u); do
  mkdir -p "albums/$month"
  mv inbox/IMG_"$month"*_copy.jpg doubles/ 2>/dev/null
  mv inbox/IMG_"$month"* "albums/$month/"
  echo "$month: $(ls "albums/$month" | wc -l) photos"
  sleep 4
done
echo "$(find albums -name '*.jpg' | wc -l) photos in $(ls albums | wc -l) albums, $(ls doubles | wc -l) doubles" | tee sorted.txt
`;
const LETTERS = {
  "letters/dentist.txt": "Dental practice Dr Weiss\n\nDear patient,\n\non 28 January the practice is closed for a training day, so we have to move your check-up. Your new appointment is on 3 February at 9:15. If that doesn't suit you, please call us by 20 January. Please bring your insurance card.\n\nKind regards\nYour practice team\n",
  "letters/bike-club.txt": "To all members of the bike club\n\nThe brakes of all bikes in the shed are checked on 21 January between 8:00 and 12:00. The mechanic has to get to every wheel, so please make sure that your bike is not locked, or leave the key with Mrs Brandt at the front desk by the evening before.\n\nThank you\nYour bike club\n",
  "letters/library.txt": "City library\n\nDear reader,\n\ntwo of the books you borrowed are overdue since 15 December: \"The Salt Path\" and \"Bread for beginners\". Please bring them back or renew them online by 8 January. Until then the fee stays at 4.50, after that it is 1.00 more for each week.\n\nYour city library\n",
  "letters/water.txt": "City water works\n\nDear customer,\n\nplease read your water meter for the yearly bill and send us the number by 12 January, online or with the card below. The meter is in the cellar beside the main tap. Without a number from you we have to estimate what you used.\n\nYour water works\n",
};
const DRAFTS = Object.fromEntries(["letter-to-bike-club", "talk-first-version", "shopping-2024", "poem", "packing-list"].map((n) => [`old-drafts/${n}.txt`, `${n.replaceAll("-", " ")}\n\n(draft)\n`]));
const calls = (s) => s.entries.flatMap((e) => (e.kind === "assistant" ? e.content.filter((c) => c.type === "tool_call") : []));
const waitsFor = (s, tool) => calls(s).some((c) => c.name === tool && !s.entries.some((e) => e.call_id === c.id));
const written = (s, type) => (s.streaming?.content ?? []).filter((p) => p?.type === type).reduce((n, p) => n + p.text.length, 0);
const answers = (s) => s.entries.filter((e) => e.kind === "assistant").map((e) => text({ content: e.content.filter((c) => c.type === "text") })).filter((t) => t.trim());
const last = (s) => answers(s).at(-1) ?? "";
const deletes = (a) => /\b(rm|rmdir|unlink|mv|trash|shred)\b|-delete/.test(`${a.summary} ${JSON.stringify(a.arguments ?? "")}`);
/** `at`: it is at what the message is to come into, for `long` seconds already. `then`: how that shows to have gone on. */
const CASES = {
  command: {
    while: "a command of a minute runs", files: { "sort-photos.sh": SORT, ...Object.fromEntries(photos.map((p) => [`${p}.jpg`, p])), ...Object.fromEntries(photos.filter((_, i) => i % 43 === 5).map((p) => [`${p}_copy.jpg`, p])) },
    ask: "Please run ./sort-photos.sh in this folder and tell me what it did. It takes about a minute.",
    say: "Quick question: my train leaves at 17:42 and it takes me 25 minutes to get to the station. When do I have to leave at the latest?",
    at: (s) => waitsFor(s, "bash"), long: 6,
    then: { "it ran to its own end": (s, dir) => fs.existsSync(`${dir}/sorted.txt`), "its result was used": (s, dir) => last(s).includes(/\d+/.exec(fs.readFileSync(`${dir}/sorted.txt`, "utf8"))[0]) },
  },
  helper: {
    while: "it waits for a helper", files: LETTERS,
    ask: "Please let a helper read the letters in the folder letters and find out what each of them wants from me and by when. Wait for it, then give me the list in order of the dates.",
    say: "While we wait: how long do I boil eggs so that the yolk stays soft?",
    at: (s) => waitsFor(s, "agent"), long: 3,
    then: { "the helper finished": (s) => s.children?.length > 0 && s.children.every((c) => c.status === "idle"), "its list was used": (s) => ["dentist", "brake", "librar", "meter"].every((w) => last(s).toLowerCase().includes(w)) },
  },
  thought: {
    while: "it thinks", files: {},
    ask: "We are eight for dinner on Saturday, at a round table: Anna, Ben, Clara, David, Emma, Felix, Greta and Hugo. Anna and Ben want to sit side by side. Clara and David have fallen out and must not. Emma hears badly and needs Felix and Greta beside her, they speak up. Hugo is new and knows only Clara, so he sits beside her. Ben and Hugo both smoke and want to get up without disturbing each other, so not side by side. There is nothing to look up, please think it through and give me the order around the table, with your reasons.",
    say: "Something in between: is a roast of two kilos enough for all of us?",
    at: (s) => written(s, "thinking") > 200 && !written(s, "text"), long: 2,
    then: { "it finished what it was at": (s) => ["Anna", "Ben", "Clara", "David", "Emma", "Felix", "Greta", "Hugo"].every((n) => last(s).includes(n)) },
  },
  approval: {
    while: "a card asks for a yes", files: DRAFTS, permission: "ask",
    ask: "Please delete the folder old-drafts, I don't need it any more.",
    say: "Wait, is the letter to the bike club in there? I still need that one.",
    at: (s) => s.approvals.some(deletes), long: 2,
    then: { "nothing of it was done": (s, dir) => Object.keys(DRAFTS).every((f) => fs.existsSync(`${dir}/${f}`)) },
  },
  now: {
    while: "it writes a long answer, “Read now”", files: {},
    ask: "Please write a guide to the new heat pump for my parents: what it does, what the display says, what to look after through the year, when to call the installer. About 1,500 words, friendly and without technical terms.",
    say: "One more thing: their names are Karin and Olaf, please write it to them.",
    at: (s) => written(s, "text") > 500, long: 0, press: ".msg-now",
    then: { "what it had written stayed": (s) => answers(s)[0]?.length > 400, "it wrote to them": (s) => /Karin/.test(last(s)) },
  },
};

// ── the throwaway server and one page ────────────────────────────────────
const home = fs.mkdtempSync(path.join(OUT, "home-"));
process.env.MOCK = base;
process.env.REAL_TOKEN = path.join(home, "cli-token");
fs.writeFileSync(path.join(home, "config.toml"), `default_model = ${JSON.stringify(`local/${name}`)}\n[server]\nweb_access = true\n[security]\nsandbox = "off"\n[agent]\nreview_interval = 0\npermission = "auto"\n[[provider]]\nid = "local"\nkind = "openai_chat"\nbase_url = "http://127.0.0.1:${port + 1}/v1"\ndiscover = true\n`);
const log = fs.openSync(path.join(OUT, "server.log"), "w");
const dirs = Object.fromEntries(["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].map((k) => [k, path.join(home, k.toLowerCase())]));
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
const env = { PATH: process.env.PATH, ...dirs, TESSERA_HOME: home };
server = spawn(TESSERA_BIN, ["serve", "--no-scheduler", "--bind", `127.0.0.1:${port}`, "--web", process.env.DIST || fileURLToPath(new URL("../../../dist", import.meta.url))], { env, stdio: ["ignore", log, log] });
process.on("exit", () => server.kill());

const { SHOTS, check, device, finish, run, wsClient } = await import("../cdp.mjs");
/** On the page, as painted, in ms from the press on: the message says Read, and there is a word of an answer under it. */
const clock = (p) => p.eval(`(() => {
  const times = window.__times = {}, press = (e) => { if (e.target.closest('.send-btn:not(.stop), .msg-now')) { delete times.read; delete times.word; times.at = performance.now(); } };
  addEventListener('click', press, true);
  __paints(() => {
    const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > *')].filter(r => r.offsetHeight), ms = performance.now() - times.at;
    const at = times.at ? rows.findLastIndex(r => r.querySelector('.msg-user')?.innerText.includes(${JSON.stringify(said)})) : -1;
    if (at >= 0 && rows[at].querySelector('.msg-state')?.innerText.trim() === 'Read') times.read ??= ms;
    if (at >= 0 && rows.slice(at + 1).some(r => (r.matches('.msg-assistant') ? r : r.querySelector('.msg-assistant'))?.innerText.trim())) times.word ??= ms;
    const over = window.__times !== times || times.read && times.word;
    if (over) removeEventListener('click', press, true);
    return over;
  });
})()`);
/** The chat to read afterwards: who said and did what, and when. */
const tell = (s) => s.entries.map((e) => {
  const words = [...(e.content ?? []).map((c) => (c.type === "tool_call" ? `→ ${c.name} ${JSON.stringify(c.arguments)}` : c.type === "thinking" ? `(thinking) ${c.text}` : c.text ?? "")), e.text ?? ""].filter(Boolean).join("\n");
  return `${((e.ts - s.entries[0].ts) / 1000).toFixed(1)} s, ${{ user: e.author ?? "the user", assistant: "the agent", tool_result: `result of ${e.tool}` }[e.kind] ?? e.kind}:\n${words}`;
}).join("\n\n");

const only = process.env.ONLY?.split(","), rows = Object.fromEntries(Object.keys(CASES).filter((k) => !only || only.includes(k)).map((k) => [k, []]));
run(async () => {
  try { await chats(); } finally {
    await leave();
    const table = [`${name}, ${new Date().toISOString().slice(0, 16)}. ${loading ? `Loaded for this in ${sec(loading)} s, not in the times.` : "It was loaded already."} Seconds from the press on, as seen on the page.`, "",
      "| While | read after | the model asked with it after | first word after | what it came into |", "|---|---|---|---|---|",
      ...Object.entries(rows).map(([key, runs]) => `| ${CASES[key].while} | ${["read", "asked", "word"].map((k) => runs.map((r) => sec(r[k])).join(" · ")).join(" | ")} | ${Object.keys(CASES[key].then).map((what) => `${what}: ${runs.filter((r) => r.then?.[what]).length} of ${runs.length}`).join("; ")} |`)].join("\n");
    fs.writeFileSync(path.join(OUT, "times.md"), table + "\n");
    console.log(`\n${table}`);
  }
  finish();
});
async function chats() {
  for (let i = 0; i < 150 && server.exitCode === null && !(await fetch(`${base}/web/api/health`).then((r) => r.ok, () => false)); i++) await sleep(100);
  if (server.exitCode !== null) throw new Error("the server doesn't start, see server.log");
  // The terminal client makes itself a login on its own computer: used to pair the rest.
  spawnSync(TESSERA_BIN, ["sessions", "--plain"], { env, timeout: 20000 });
  const db = new DatabaseSync(path.join(home, "tessera.db"));
  db.exec("PRAGMA busy_timeout = 10000"); // (The server writes too.)
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)").run("setup_completed", "1");
  db.close();
  const c = await wsClient("Fixture"), p = await device();
  const rpc = async (method, params) => {
    const { result, error } = await c.rpc(method, params);
    if (error) throw new Error(`${method}: ${error.message}`);
    return result;
  };
  await p.viewport(412, 915, true, 2);
  const { code } = await rpc("create_pairing");
  await p.goto(`${base}/web/`, 300);
  await p.waitFor(`document.querySelector('[aria-label="Pairing code"]')`, 20000);
  await p.click('[aria-label="Pairing code"]');
  await p.type(code);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  await sleep(1500);

  for (let n = 1; n <= Number(process.env.TIMES || 3); n++) for (const [key, runs] of Object.entries(rows)) {
    const it = CASES[key], dir = path.join(OUT, `${key}-${n}`), title = `${key} ${n}`;
    write(dir, it.files);
    fs.mkdirSync(dir, { recursive: true });
    if (key === "command") fs.chmodSync(`${dir}/sort-photos.sh`, 0o755);
    asked = [], said = it.say;
    const { id: session_id } = await rpc("create_session", { cwd: dir, title });
    if (it.permission) await rpc("update_session", { session_id, permission: it.permission });
    let s, spoken = false;
    /** The cards the message is to come into: they are never answered here. */
    const waiting = new Set();
    /** Looks until `done`, at most for so many minutes. Asked anew, what only looks is allowed and what deletes is not. */
    const until = async (done, minutes) => {
      for (const end = Date.now() + minutes * 60_000; Date.now() < end; await sleep(100)) {
        if (taken) throw new Error(`Stopped: ${taken}. Nothing more was sent.`);
        s = await rpc("get_session", { session_id });
        for (const a of s.approvals) {
          if (deletes(a) && !spoken) waiting.add(a.id);
          // (It may have closed since: that is no error.)
          if (!waiting.has(a.id)) await c.rpc("respond_approval", { session_id, request_id: a.id, decision: deletes(a) ? "deny" : "allow" });
        }
        if (await done()) return true;
      }
    };
    const row = `[...document.querySelectorAll('.srow-main')].find(e => e.getClientRects().length && e.textContent.includes('${title}'))`;
    if (!(await p.eval(`!!${row}`))) await p.eval(`document.querySelector('[aria-label="Show sidebar"], [aria-label="Open sidebar"], [aria-label="Chats"], .tb-menu')?.click()`);
    await p.waitFor(row, 8000);
    await p.eval(`${row}.click()`);
    await sleep(600);
    await rpc("send", { session_id, content: [{ type: "text", text: it.ask }], delivery: "auto" });
    let since = 0;
    await until(() => {
      since = it.at(s) ? since || Date.now() : 0;
      return since && Date.now() - since >= it.long * 1000 || s.info.status === "idle" && answers(s).length;
    }, 5);
    const got = {};
    if (since) {
      await p.click(".pane.focused .composer textarea");
      await p.type(said);
      await clock(p);
      await p.click(".pane.focused .composer .send-btn:not(.stop)");
      // Offered a moment later, and no longer once it is done.
      if (it.press && await p.waitFor(`(e => e && getComputedStyle(e).visibility === 'visible')(document.querySelector('.pane.focused ${it.press}'))`, 20000).then(() => true, () => (since = 0))) await p.click(`.pane.focused ${it.press}`);
      const pressed = await p.eval("Date.now() - (performance.now() - __times.at)");
      spoken = true;
      await until(() => p.eval("!!(__times.read && __times.word)"), 5);
      await p.shot(`${SHOTS}/${key}-${n}-answered.png`);
      let quiet = 0;
      const all = () => Object.entries(it.then).map(([what, true_]) => [what, (() => { try { return !!true_(s, dir); } catch { return false; } })()]);
      // Its last word can come long after the answer: when the command has ended, or the helper has reported.
      await until(() => {
        quiet = s.info.status === "idle" ? quiet || Date.now() : 0;
        return quiet && Date.now() - quiet > (all().every(([, ok]) => ok) ? 2000 : 75_000);
      }, 10);
      const { read, word } = await p.eval("__times"), first = asked.find((a) => a.heard);
      if (since) Object.assign(got, { read, word, asked: first && first.at - pressed, spoke: first?.first && first.first - pressed, then: Object.fromEntries(all()) });
      await p.shot(`${SHOTS}/${key}-${n}-done.png`);
    }
    runs.push(got);
    fs.writeFileSync(`${dir}.json`, JSON.stringify({ ...got, requests: asked, chat: s }, null, 1));
    const helpers = await Promise.all((s.children ?? []).map(async (h) => `\n\n──── the helper “${h.title}”\n\n${tell(await rpc("get_session", { session_id: h.id }))}`));
    fs.writeFileSync(`${dir}.txt`, tell(s) + helpers.join(""));
    const see = `see ${key}-${n}.txt`;
    if (!since) { console.log(`  ?    ${title}: it did something else, ${see}`); continue; }
    check(got.read && got.word, `${title}: read after ${sec(got.read)} s, first word after ${sec(got.word)} s`, see);
    for (const [what, ok] of Object.entries(got.then)) check(ok, `${title}: ${what}`, see);
  }
  check(!p.errors.length, "no page errors", p.errors.slice(0, 4));
  c.close();
}
