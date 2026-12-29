// What somebody leaves behind in an earlier version, and whether the next one still has it (scripts/test-windows.ps1 -Before).
//   PORT=… TESSERA_BIN=…/tessera.exe TESSERA_DATA=…/tessera AI_PORT=… KEPT=file node windows-before.mjs leave|look [VERSION]
// Only requests the first public version (0.2.0) knows.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const { PORT, TESSERA_BIN, TESSERA_DATA, AI_PORT, KEPT } = process.env, [what, version] = process.argv.slice(2);
const base = `http://127.0.0.1:${PORT}`, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (ok, say, found) => {
  if (!ok) bad++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${say}${ok || found === undefined ? "" : ` | found: ${JSON.stringify(found).slice(0, 500)}`}`);
};

async function connect(token) {
  const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws?token=${encodeURIComponent(token)}`), waiting = new Map();
  let n = 0;
  ws.onmessage = (m) => {
    const answer = JSON.parse(m.data);
    waiting.get(answer.id)?.(answer);
    waiting.delete(answer.id);
  };
  await new Promise((done, fail) => {
    ws.onopen = done;
    ws.onerror = () => fail(new Error("this login isn't let in"));
  });
  const rpc = async (method, params) => {
    const answer = await new Promise((done) => {
      waiting.set(++n, done);
      ws.send(JSON.stringify({ id: n, method, ...(params ? { params } : {}) }));
    });
    if (answer.error) throw new Error(`${method}: ${JSON.stringify(answer.error)}`);
    return answer.result;
  };
  await rpc("hello", { client: "test", version: "0" });
  return { rpc, close: () => ws.close() };
}

/** Asks, and waits until the made-up AI has answered `times` times in this chat. */
async function ask(c, id, text, times) {
  await c.rpc("send", { session_id: id, content: [{ type: "text", text }], delivery: "auto" });
  let words = "";
  for (let i = 0; i < 150; i++) {
    await sleep(200);
    words = JSON.stringify((await c.rpc("get_session", { session_id: id })).entries);
    if (words.split("Yes, I'm here on your computer.").length > times) return true;
  }
  return words.slice(-400);
}

try {
  if (what === "leave") {
    // The program makes itself a login on its own computer.
    spawnSync(TESSERA_BIN, ["sessions", "--plain"], { timeout: 30000 });
    const c = await connect(fs.readFileSync(path.join(TESSERA_DATA, "cli-token"), "utf8").trim());
    await c.rpc("save_provider", { spec: { id: "made-up", name: "Made-up AI", kind: "openai_chat", base_url: `http://127.0.0.1:${AI_PORT}/v1`, discover: true, models: [] } });
    await c.rpc("set_default_model", { model: { provider: "made-up", model: "stand-in" } });
    await c.rpc("complete_setup");
    const chat = await c.rpc("create_session", { title: "Holiday plans" });
    const answered = await ask(c, chat.id, "Hello, are you there?", 1);
    check(answered === true, "a chat in the earlier version gets its answer", answered);
    await c.rpc("update_session", { session_id: chat.id, pinned: true });
    const { code } = await c.rpc("create_pairing");
    const paired = await (await fetch(`${base}/api/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, device_name: "A phone" }) })).json();
    fs.writeFileSync(KEPT, JSON.stringify({ chat: chat.id, phone: paired.token }));
    c.close();
  } else {
    const kept = JSON.parse(fs.readFileSync(KEPT, "utf8"));
    const health = await (await fetch(`${base}/api/health`)).json();
    check(health.version === version, `the server at the same address is ${version}`, health);
    const c = await connect(kept.phone);
    check(true, "the phone that was paired is still let in");
    const chat = (await c.rpc("list_sessions", { archived: false })).find((s) => s.id === kept.chat);
    check(chat?.title === "Holiday plans" && chat.pinned, "the chat is there, pinned as it was", chat);
    const answered = await ask(c, kept.chat, "And now, are you there?", 2);
    check(answered === true, "it has its words and goes on with the same AI", answered);
    c.close();
  }
} catch (e) {
  check(false, `${what} gets to its end`, e.message);
}
process.exit(bad ? 1 : 0);
