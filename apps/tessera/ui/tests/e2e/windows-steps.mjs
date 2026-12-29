// What the test on a real Windows presses (real/windows-app.mjs), here against the mock and the stand-in for the app's
// native side: a page that changed is noticed now, and not when a release is being made. Closing the window is
// played: the page goes, and another one opens as the version it is then.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { APP, MOCK, SCRATCH, check, device, finish, mock, run, sleep, wsClient } from "./cdp.mjs";
import { source } from "./update-shell.mjs";

const latest = { version: "0.3.1", notes: ["One press updates every computer."] };
const windows = `Object.defineProperty(Navigator.prototype, "platform", { get: () => "Win32" });`;
/** The app's window, opened; `small`: on a desktop so small that the sidebar waits behind its button. */
async function open(app = {}, { start = {}, first = false, small = false } = {}) {
  const { token } = await (await fetch(MOCK + "/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "123456", device_name: "This app" }) })).json();
  const p = await device();
  await p.viewport(...(small ? [1008, 680] : [1280, 860]));
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: windows + source(token, { version: "0.3.0", platform: "windows-x86_64-desktop", way: "setup", brings_server: true, ...app }, start, first) });
  await p.goto(APP, 600);
  return p;
}
/** One step as the script on Windows takes it; `meanwhile` is what the computer does. */
async function step(words, meanwhile, wants = 0) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("real/windows-app.mjs", import.meta.url)), ...words], { env: { ...process.env, E2E_OUT: SCRATCH }, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  child.stdout.on("data", (d) => (said += d));
  child.stderr.on("data", (d) => (said += d));
  const ended = new Promise((r) => child.once("exit", r));
  await meanwhile?.();
  const code = await ended;
  console.log(said.replace(/^/gm, "    ").trimEnd());
  check(wants ? code !== 0 && /FAIL/.test(said) : code === 0 && /ok /.test(said) && !/FAIL/.test(said), `${words.join(" ")}: ${wants ? "says that it isn't so" : "goes through"}`);
}
const running = (p) => p.waitFor(`__shell.running?.stage === 'restarting'`, 60000);

run(async () => {
  await mock("/__mock/reset?fresh=1&unconfigured=1");
  let p = await open({}, { first: true });
  await step(["start"]);
  await p.close();

  // A command refused because Windows hasn't allowed it, "Allow" refused, then allowed by an administrator.
  await mock("/__mock/reset");
  await mock("/__mock/claude-code?state=missing");
  await mock("/__mock/claude-setup?guard=office-pc");
  p = await open({}, { small: true });
  await p.eval(`window.__shell.more = { this_computer_status: () => ({ node: null, appServer: 'office-pc', serverHere: true }), this_computer_guard_install() { throw "it wasn't approved in Windows' administrator prompt"; } }`);
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  const c = await wsClient("windows-steps");
  const chat = (await c.rpc("create_session", { title: "Tidy the downloads", permission: "auto" })).result.id;
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${JSON.stringify(chat)}, { pane: m.workspace.focused() }))`);
  await c.rpc("send", { session_id: chat, content: [{ type: "text", text: "Please sort my downloads" }] });
  await step(["allow", "refused"]);
  await step(["claude", "waits"]);
  await mock("/__mock/claude-setup?guard=");
  await step(["allow", "there"]);
  await step(["claude", "next"]);
  await p.close();

  // Signed by another: the server's words, and nothing to press.
  await mock("/__mock/reset");
  await mock("/__mock/updates", { status: { current: "0.3.0" }, finds: { status: { problem: "The new version isn't signed by Tessera's maker, so it wasn't used." } } });
  p = await open({}, { small: true });
  await p.waitFor(`document.querySelector('.workspace')`, 20000);
  await step(["unsigned", "0.3.1"]);
  await p.close();

  // A setup that gives up: the window was closed for it, and the version before opens and says so.
  await mock("/__mock/updates", { status: { current: "0.3.0", problem: null }, finds: { status: { problem: null, latest } } });
  p = await open({}, { start: { ms: 600, stays: true } });
  await step(["failing", "0.3.1"], async () => {
    await running(p);
    await p.close();
    p = await open({ failed: "The setup stopped before it was done. This is still the version before." });
  });
  await p.close();

  // One that works: gone, and there again as the new version.
  await mock("/__mock/updates", { status: { current: "0.3.0", problem: null, latest: null }, finds: { status: { problem: null, latest } } });
  p = await open({}, { start: { ms: 600, stays: true } });
  await step(["update", "0.3.1"], async () => {
    await running(p);
    await p.close();
    await mock("/__mock/updates", { status: { current: "0.3.1", latest } });
    await sleep(1500);
    p = await open({ version: "0.3.1" });
  });
  await p.close();

  // And it sees when it isn't: the app came back as it was, without a word.
  await mock("/__mock/updates", { status: { current: "0.3.0", latest } });
  p = await open({}, { start: { ms: 600, stays: true } });
  await step(["failing", "0.3.1"], async () => {
    await running(p);
    await p.close();
    p = await open();
  }, 1);
  await p.close();
  finish();
});
