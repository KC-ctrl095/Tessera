// Signing in to a Claude plan with a real server and the built app (opt-in: needs a built server and dist), with the
// stand-ins for Anthropic's installer and for Claude Code (crates/server/tests/fixtures): a phone does the first run, goes
// away in the middle, comes back, the server restarts in the middle, a second device takes over, the panel is closed.
//   TESSERA_BIN=target/debug/tessera CHROMIUM=/path/to/chrome CDP_PORT=19402 PORT=19400 E2E_OUT=/new/dir \
//     node tests/e2e/real/signin-claude.mjs
// REAL_CLAUDE=/path/to/claude: Anthropic's own program instead, in an empty folder, up to the page it names and one wrong
// code. It never signs in.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { TESSERA_BIN, REAL_CLAUDE, E2E_OUT: OUT } = process.env;
const port = Number(process.env.PORT || 19400), base = `http://127.0.0.1:${port}`;
if (!TESSERA_BIN || !OUT || port === 7878) throw new Error("Set TESSERA_BIN and E2E_OUT, and a port of its own");
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const dist = process.env.DIST || here("../../../dist"), fixtures = here("../../../../../../crates/server/tests/fixtures/");
const root = fs.mkdtempSync(path.join(OUT, "real-")), home = path.join(root, "home"), data = path.join(root, "data"), bin = path.join(root, "bin");
const state = path.join(home, "stand-in"), local = path.join(home, ".local/bin");
for (const d of [home, data, bin, state]) fs.mkdirSync(d, { recursive: true });
for (const name of ["claude-stand-in.sh", "curl-stand-in.sh"]) {
  fs.copyFileSync(path.join(fixtures, name), path.join(bin, name));
  fs.chmodSync(path.join(bin, name), 0o755);
}
fs.symlinkSync("curl-stand-in.sh", path.join(bin, "curl"));
if (REAL_CLAUDE) {
  fs.mkdirSync(local, { recursive: true });
  fs.symlinkSync(REAL_CLAUDE, path.join(local, "claude"));
}
fs.writeFileSync(path.join(data, "config.toml"), "[server]\nweb_access = true\n");
Object.assign(process.env, { MOCK: base, APP: `${base}/web/`, ["REAL_" + "TOKEN"]: path.join(data, "cli-token") });

const log = fs.openSync(path.join(OUT, "server.log"), "a");
const env = { PATH: `${bin}:/usr/bin:/bin`, LANG: "C.UTF-8", HOME: home, XDG_DATA_HOME: path.join(home, "xdg-data"), XDG_CONFIG_HOME: path.join(home, "xdg-config"), XDG_CACHE_HOME: path.join(home, "xdg-cache"), TESSERA_HOME: data };
let server;
const start = () => (server = spawn(TESSERA_BIN, ["serve", "--bind", `127.0.0.1:${port}`, "--web", dist], { env, stdio: ["ignore", log, log] }));
process.on("exit", () => server?.kill());
start();

const { SHOTS, check, device, finish, run, sleep, wsClient } = await import("../cdp.mjs");
const up = async () => { for (let i = 0; i < 300 && !(await fetch(`${base}/web/api/health`).then((r) => r.ok, () => false)); i++) await sleep(100); };
const ran = () => { try { return fs.readFileSync(path.join(state, "ran"), "utf8").trim().split("\n").filter((l) => /^auth login/.test(l)).length; } catch { return 0; } };
const now = (p) => p.eval(`document.querySelector('.signin-now')?.textContent.trim() ?? ''`);
const screen = (p) => p.eval(`[...document.querySelectorAll('.signin .xterm-rows > div')].map((r) => r.textContent.replace(/\\u00a0/g, ' ')).join('')`);
const until = (p, js, ms = 15000) => p.waitFor(js, ms).then(() => true, () => false);
const button = (label, sel) => `[...document.querySelectorAll(${JSON.stringify(sel)})].some((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`;
const press = async (p, label, sel = ".signin .btn") => (await p.waitFor(button(label, sel), 15000), p.clickText(sel, label));
/** What this page opens and copies, instead of a real window and clipboard. */
const watch = (p, clip) => p.eval(`(() => { window.__opened = []; window.open = (u) => (window.__opened.push(u), null); Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: () => Promise.resolve(${JSON.stringify(clip)}), writeText: () => Promise.resolve() } }); })()`);

const pair = async (c, w, h, touch) => {
  const p = await device();
  await p.viewport(w, h, touch, touch ? 2 : 1);
  const { result } = await c.rpc("create_pairing");
  await p.goto(`${base}/web/`, 300);
  await p.waitFor(`document.querySelector('[aria-label="Pairing code"]')`, 20000);
  await p.click('[aria-label="Pairing code"]');
  await p.type(result.code);
  await p.waitFor(`document.querySelector('.ai-claude .btn')`, 20000);
  return p;
};
const page = async (p) => {
  if (!(await until(p, button("Open sign-in page", ".signin .btn"), 30000))) throw new Error(`no page to open: ${await p.eval(`document.querySelector('.signin')?.innerText ?? document.body.innerText.slice(0, 400)`)} ${p.errors}`);
  await press(p, "Open sign-in page");
  await sleep(300);
  return p.eval(`window.__opened.at(-1) ?? ''`);
};

run(async () => {
  await up();
  // (The command line's first call writes its key.)
  spawnSync(TESSERA_BIN, ["sessions", "--plain"], { env, timeout: 20000 });
  const c = await wsClient("Fixture");
  const status = async () => (await c.rpc("claude_code_status", { refresh: true })).result;
  const phone = await pair(c, 412, 915, true);
  const shot = (p, name) => p.shot(`${SHOTS}/real-signin-${REAL_CLAUDE ? "live-" : ""}${name}.png`);
  await watch(phone, "half-a-code");

  await press(phone, "Sign in", ".ai-claude .btn");
  if (!REAL_CLAUDE) await press(phone, "Install Claude Code");
  const at = await page(phone);
  // (The real one is short: one value nobody can read. Said by its length only.)
  const whole = REAL_CLAUDE ? /^https:\/\/claude\.(ai|com)\/(cai\/)?oauth\/authorize\?[\w%.=&~+:-]{40,}$/ : /^https:\/\/claude\.ai\/oauth\/authorize\?.*&state=not-a-real-state$/;
  check(whole.test(at), "the phone gets Anthropic's whole address", at.length);
  await shot(phone, "1-page");
  await press(phone, "Paste code");
  check(await until(phone, `/full code/.test([...document.querySelectorAll('.signin .xterm-rows > div')].map((r) => r.textContent.replace(/\\u00a0/g, ' ')).join(''))`), "what is pasted reaches the program, with Enter: it says that this is not a whole code", (await screen(phone)).replace(/https\S+/g, "…"));
  await shot(phone, "2-wrong-code");
  if (REAL_CLAUDE) {
    await press(phone, "Close", ".ai-claude .btn");
    check(await until(phone, `!document.querySelector('.signin')`), "closed");
    await sleep(1500);
    const s = await status();
    check(s.installed && !s.signed_in && !s.running && s.next === "sign_in", "the program is gone and nobody is signed in", { ...s, path: undefined });
    return finish();
  }

  // The app is thrown out of the phone's memory while its browser is open.
  await phone.reload(1500);
  await watch(phone, "made-up#code");
  check((await until(phone, button("Paste code", ".signin .btn"))) && /full code/.test(await screen(phone)) && ran() === 1, "a reload in the middle: the same sign-in is there, with its screen", [ran(), await screen(phone)]);

  // The server restarts in the middle.
  const end = new Promise((r) => server.once("exit", r));
  server.kill("SIGINT");
  await end;
  start();
  await up();
  check(await until(phone, `/^Tessera restarted\\. Try again\\.$/.test(document.querySelector('.signin-now')?.textContent.trim() ?? '')`, 40000), "a restart in the middle: it says so", await now(phone));
  await shot(phone, "3-restarted");
  await press(phone, "Try again");
  await page(phone);
  check(ran() === 2, "…and one press starts it again", ran());

  // A second device goes on with it.
  const c2 = await wsClient("Fixture 2");
  const desk = await pair(c2, 1440, 900, false);
  await watch(desk, "made-up#code");
  await press(desk, "Sign in", ".ai-claude .btn");
  await page(desk);
  check(await until(phone, `/^Continued on another device\\.$/.test(document.querySelector('.signin-now')?.textContent.trim() ?? '')`), "a second device: the first one says where it went", await now(phone));
  await shot(phone, "4-elsewhere");

  // Closed in the middle: its program ends.
  await press(desk, "Close", ".ai-claude .btn");
  await sleep(1500);
  const left = (await c2.rpc("claude_code_status", { refresh: true })).result;
  check(!left.running && !left.signed_in && left.next === "sign_in", "closed in the middle: nothing is left running, nobody is signed in", left);
  await press(desk, "Sign in", ".ai-claude .btn");
  await page(desk);
  await press(desk, "Paste code");
  check(await until(desk, `!document.querySelector('.setup-wizard') && !document.querySelector('.ai-claude')`, 20000), "signed in: straight into the chat", await desk.eval(`document.body.innerText.slice(0, 300)`));
  await sleep(800);
  await shot(desk, "5-chat");
  check(await until(phone, `!document.querySelector('.ai-claude')`, 20000), "…and the phone goes on too, without a press", await phone.eval(`document.body.innerText.slice(0, 300)`));
  await shot(phone, "6-chat");
  const s = (await c2.rpc("setup_status")).result;
  check(s.default_model?.provider === "claude-code", "a Claude model is ready", s.default_model);
  const everywhere = [path.join(OUT, "server.log"), ...fs.readdirSync(data, { recursive: true }).map((f) => path.join(data, f))].filter((f) => fs.statSync(f).isFile());
  const kept = everywhere.filter((f) => /made-up#code|not-a-real-state|half-a-code/.test(fs.readFileSync(f, "latin1")));
  check(everywhere.length > 3 && !kept.length, "nothing of it is in the server's log or files", [everywhere.length, kept]);
  finish();
});
