// A made-up Claude Code for tests on real computers, Windows too (the server's tests have theirs in bash and Python).
// It signs in with a made-up code, answers a sentence, and asks before it runs the one command it knows. It talks to
// nobody. Its state is the folder stand-in in the person's home: `signed-in`, and `ran`, one line a start.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2), after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const state = path.join(os.homedir(), "stand-in"), mark = path.join(state, "signed-in");
try {
  fs.mkdirSync(state, { recursive: true });
  fs.appendFileSync(path.join(state, "ran"), JSON.stringify(args).slice(0, 400) + "\n");
} catch { /* in a sandbox that lets it write nothing there */ }
const lines = () => readline.createInterface({ input: process.stdin });

/** What the real one prints in a terminal: the address once as a link and once to be read. */
const PAGE = "https://claude.ai/oauth/authorize?z-made-up-for-tests-and-no-real-request-0000";
function signIn() {
  const ask = () => process.stdout.write("Paste code here if prompted > ");
  console.log(`Opening browser to sign in…\nIf the browser didn't open, visit:\n\x1b]8;;${PAGE}\x07\x1b[94m${PAGE}\x1b[39m\x1b]8;;\x07`);
  ask();
  lines().on("line", (typed) => {
    const said = typed.replace(/\x1b\[20[01]~/g, "").trim();
    if (said === "made-up#code") {
      fs.writeFileSync(mark, "");
      console.log("Login successful.");
      process.exit(0);
    }
    if (said) console.log("That doesn't look like the full code. Copy all of it, including the # in the middle.");
    ask();
  }).on("close", () => process.exit(1));
}

const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };
const over = (text) => ({ type: "result", subtype: "success", is_error: false, result: text, usage, total_cost_usd: 0.0001, modelUsage: { "claude-test-9": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, costUSD: 0.0001, contextWindow: 200000 } } });

/** One request without a chat: a title. */
async function once() {
  for await (const _ of process.stdin);
  console.log(JSON.stringify(over("Claude on this computer")));
}

function chat() {
  const session = after("--resume") ?? randomUUID(), waiting = new Map();
  let hooks = {}, n = 0, turns = Promise.resolve();
  const say = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  const event = (e) => say({ type: "stream_event", parent_tool_use_id: null, event: e });
  const ask = (request) => new Promise((yes) => {
    const request_id = `ask-${++n}`;
    waiting.set(request_id, yes);
    say({ type: "control_request", request_id, request });
  });
  const reply = (request_id, response = {}) => say({ type: "control_response", response: { subtype: "success", request_id, response } });
  const mcp = (method, params) => ask({ subtype: "mcp_message", server_name: "tessera", message: { jsonrpc: "2.0", id: ++n, method, params } });

  /** A reply: a sentence, or one call. */
  function speak(text, call) {
    const id = `msg_${++n}`, part = call ? { type: "tool_use", ...call } : { type: "text", text };
    event({ type: "message_start", message: { id } });
    event({ type: "content_block_start", index: 0, content_block: call ? { ...part, input: {} } : { type: "text", text: "" } });
    event({ type: "content_block_delta", index: 0, delta: call ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text } });
    say({ type: "assistant", parent_tool_use_id: null, message: { id, model: "claude-test-9", content: [part], usage } });
    event({ type: "message_stop" });
  }
  /** Why a call may not be made: its hooks are asked before each one. */
  async function refusal({ id, name, input }) {
    for (const h of hooks.PreToolUse ?? []) {
      if (h.matcher && !h.matcher.split("|").includes(name)) continue;
      for (const callback_id of h.hookCallbackIds) {
        const r = await ask({ subtype: "hook_callback", callback_id, tool_use_id: id, input: { hook_event_name: "PreToolUse", session_id: session, cwd: process.cwd(), tool_name: name, tool_input: input, tool_use_id: id } });
        const says = r.response?.hookSpecificOutput ?? {};
        if (says.permissionDecision === "deny") return says.permissionDecisionReason ?? "Not allowed.";
      }
    }
  }
  async function turn(m) {
    say({ type: "system", subtype: "init", session_id: session, model: "claude-test-9", apiKeySource: "none", mcp_servers: [{ name: "tessera", status: "connected" }] });
    if (args.includes("--replay-user-messages")) say({ ...m, isReplay: true, session_id: session });
    const parts = m.message.content.filter((p) => p.type === "text").map((p) => p.text);
    const said = (parts.findLast((t) => !t.startsWith("[Environment update]")) ?? "").split("[The new message:]").at(-1);
    let answer = /are you there/i.test(said) ? "Yes, I'm here on your computer." : "ok";
    if (/run a command/i.test(said)) {
      // (With Tessera's tool, as it is told to where a server keeps keys. The person is asked there.)
      const call = { id: `toolu_${++n}`, name: "mcp__tessera__bash", input: { command: "echo tessera-ran-this" } };
      speak("", call);
      const no = await refusal(call);
      const made = no ? null : (await mcp("tools/call", { name: "bash", arguments: call.input, _meta: { "claudecode/toolUseId": call.id } })).response?.mcp_response;
      const told = no ?? (made?.result ? made.result.content.map((c) => c.text ?? "").join("\n") : JSON.stringify(made));
      say({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: told, is_error: !!(no || made?.result?.isError) }] } });
      answer = /^\s*tessera-ran-this\s*$/m.test(told) ? "The command said: it ran." : `The command didn't run. ${told.slice(0, 400)}`;
    }
    speak(answer);
    say({ ...over(answer), session_id: session, fast_mode_state: "off" });
  }

  lines().on("line", (line) => {
    const m = JSON.parse(line), { subtype } = m.request ?? {};
    if (m.type === "control_response") return waiting.get(m.response.request_id)?.(m.response);
    if (m.type === "user" && m.shouldQuery === false) return say({ ...m, isReplay: true });
    if (m.type === "user") return void (turns = turns.then(() => turn(m)));
    if (m.type !== "control_request") return;
    if (subtype !== "initialize") return reply(m.request_id);
    hooks = m.request.hooks ?? {};
    reply(m.request_id, { hooks_applied: true, hook_on_failure_supported: true, models: [{ value: "default", displayName: "Default" }, { value: "opus", displayName: "Opus 9", supportedEffortLevels: ["low", "high"] }] });
    // Its servers are connected while it starts.
    if (/"tessera"/.test(after("--mcp-config") ?? "")) void mcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-code" } }).then(() => mcp("tools/list"));
  }).on("close", () => void turns.then(() => process.exit(0)));
}

if (args[0] === "--version") console.log("2.1.354 (Claude Code)");
else if (args[0] === "auth" && args[1] === "login") signIn();
else if (args[0] === "auth" && args[1] === "status") {
  const loggedIn = fs.existsSync(mark);
  console.log(JSON.stringify(loggedIn ? { loggedIn, authMethod: "claude.ai", apiProvider: "firstParty", email: "someone@example.com", subscriptionType: "max" } : { loggedIn, authMethod: "none", apiProvider: "firstParty" }));
  process.exitCode = loggedIn ? 0 : 1;
} else if (after("--output-format") === "json") await once();
else if (after("--output-format") === "stream-json") chat();
else {
  console.error(`the stand-in doesn't know: ${args.join(" ")}`);
  process.exitCode = 2;
}
