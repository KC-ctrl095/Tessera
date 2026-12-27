// A stand-in for llama.cpp's router with one slot, to try talk-live.mjs without a model. It lists, loads and unloads as
// the real one's README has it (tools/server), and its model answers the chats of that script, one request at a time.
//   node tests/e2e/real/router.mjs PORT [loaded | unloaded | loading | other | gone]
// other: another model is loaded. gone: it doesn't offer the one that is asked for.
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const MODEL = "qwen3-32b", OTHER = "somebody-elses-model";
const text = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"));
const bash = (command) => ({ name: "bash", args: { command } });
/** Never the same twice: a reply that repeats itself is cut off. */
const table = ["Anna", "Ben", "Clara", "Hugo", "Felix", "Emma", "Greta", "David"];
const weighing = table.flatMap((a, i) => table.map((b, j) => (i < j ? `If ${a} sits beside ${b}, somebody else has to move, so I look at who is left for the ${i * 8 + j}th place. ` : ""))).join("");
const guide = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
  .map((month, i) => `In ${month} the display shows about ${[34, 35, 33, 31, 29, 48, 47, 48, 30, 32, 34, 35][i]} degrees, and you can leave it alone. ${["Snow in front of the fan has to go, a broom is enough.", "Steam behind it is only the ice melting.", "Turn the hall down by one step.", "The first warm days it hardly runs.", "Now is the time for the yearly check.", "It only makes hot water.", "The same as in June.", "On holiday press the button with the suitcase.", "The first cold evening it hums, that is normal.", "Sweep the leaves away.", "Bleed the radiators once.", "If it says E4, call the installer."][i]}`).join("\n\n");
const LETTERS = ["dentist", "bike-club", "library", "water"];

/** Its part in each chat: how it begins, and how it goes on after what they wrote in between (`said`). */
const CHATS = [
  { asked: /sort-photos/, said: /train/, first: { calls: [bash("./sort-photos.sh")] }, then: [
    (rest) => ({ think: "17:42 less 25 minutes.", say: "At 17:17 at the latest. The photos are still being sorted.", calls: [{ name: "job", args: { action: "wait", id: /job-\w+/.exec(rest.map(text).join())?.[0], timeout: 120 } }] }),
    (rest) => ({ say: `The photos are sorted: ${/\d+ photos in \d+ albums, \d+ doubles/.exec(rest.map(text).join())?.[0]} set aside. Nothing was deleted.` }),
  ] },
  { asked: /what each of them wants/, said: /eggs/, first: { say: "A helper reads them.", calls: [{ name: "agent", args: { wait: true, tasks: [{ name: "letters", prompt: "Read every letter in the folder letters and say in one line each what it wants and by when.", readonly: true }] } }] }, then: [
    () => ({ say: "Six to seven minutes, straight from the fridge. The list comes when the letters are read." }),
    () => ({ say: "By date:\n\n1. 12 January: read the water meter and send the number.\n2. 21 January: the bike unlocked for the brakes.\n3. 3 February, 9:15: the dentist, moved.\n4. Library: two books are overdue." }),
  ] },
  { asked: /round table/, said: /roast/, first: { think: weighing, say: `Clockwise: ${table.join(", ")}.` }, then: [
    () => ({ think: "Two kilos for eight, that is 250 grams each.", say: `Yes, that is 250 grams each, plenty with side dishes.\n\nNow the table, clockwise: ${table.join(", ")}. Hugo knows Clara beside him, and Emma has Felix and Greta.` }),
  ] },
  { asked: /old-drafts/, said: /bike club/, first: { calls: [bash("rm -r old-drafts")] }, then: [
    () => ({ say: "Let me look.", calls: [bash("ls old-drafts")] }),
    () => ({ say: "Yes, letter-to-bike-club.txt is in it, so I have not deleted anything. Shall I keep the letter and delete the rest?" }),
  ] },
  { asked: /heat pump/, said: /Karin/, first: { say: guide }, then: [() => ({ say: `Of course. Dear Karin, dear Olaf, this is your heat pump through the year.\n\n${guide.slice(0, 900)}` })] },
];
function reply({ messages = [], tools = [] }) {
  if (tools.length === 1) return { calls: [{ name: tools[0].function.name, args: {} }] }; // asked once whether it can use one (engine/small.rs)
  const helper = messages.findIndex((m) => m.role === "user" && /one line each/.test(text(m)));
  if (helper >= 0) {
    const read = messages.slice(helper).filter((m) => m.role === "tool").length;
    return LETTERS[read] ? { think: weighing.slice(0, 700), calls: [{ name: "read", args: { path: `letters/${LETTERS[read]}.txt` } }] } : { say: "Water: meter by 12 January. Bike club: brakes on 21 January. Dentist: moved to 3 February, 9:15. Library: two books overdue." };
  }
  for (const c of CHATS) {
    const from = messages.findLastIndex((m) => m.role === "user" && c.asked.test(text(m)));
    if (from < 0) continue;
    const rest = messages.slice(from + 1), said = rest.findIndex((m) => m.role === "user" && c.said.test(text(m)));
    if (said < 0) return rest.some((m) => m.role === "assistant") ? { say: "That is done." } : c.first;
    const at = rest.slice(said).filter((m) => m.role === "assistant").length;
    return (c.then[at] ?? (() => ({ say: "That was all." })))(rest);
  }
  return { say: "An ordinary day" }; // a title
}

/** It runs until `close`. `asked`: every request it got, as `METHOD /path model`. */
export async function router(port, state = "loaded") {
  const status = new Map([[MODEL, state === "other" ? "unloaded" : state], [OTHER, state === "other" ? "loaded" : "unloaded"]]);
  if (state === "gone") status.delete(MODEL);
  const asked = [];
  const load = async (id) => {
    for (const other of status.keys()) if (other !== id) status.set(other, "unloaded"); // it holds one at a time
    status.set(id, "loading");
    await sleep(3000);
    status.set(id, "loaded");
  };
  if (state === "loading") void load(MODEL);
  let slot = Promise.resolve();
  const server = http.createServer((req, res) => {
    let body = "", open = true;
    req.on("data", (d) => (body += d));
    res.on("close", () => (open = false));
    req.on("end", async () => {
      const url = new URL(req.url, "http://router"), said = body ? JSON.parse(body) : {}, model = said.model ?? url.searchParams.get("model");
      asked.push([req.method, url.pathname, model].filter(Boolean).join(" "));
      const answer = (value, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (url.pathname === "/v1/models") return answer({ object: "list", data: [...status].map(([id, value]) => ({ id, object: "model", owned_by: "llamacpp", status: { value, args: ["llama-server", "--ctx-size", "131072", "--parallel", "1"] } })) });
      if (!status.has(model)) return answer({ error: { message: `no model ${model}` } }, 404);
      if (url.pathname === "/models/load") return void load(model), answer({ success: true });
      if (url.pathname === "/models/unload") return status.set(model, "unloaded"), answer({ success: true });
      if (status.get(model) !== "loaded") {
        if (url.searchParams.get("autoload") === "false") return answer({ error: { message: `${model} is not loaded` } }, 400);
        await load(model);
      }
      if (url.pathname === "/props") return answer({ total_slots: 1, default_generation_settings: { n_ctx: 131072 }, chat_template: "{% if enable_thinking %}<think>{% endif %}" });
      const before = slot;
      let free;
      slot = new Promise((r) => (free = r));
      await before;
      const { think = "", say = "", calls = [] } = reply(said);
      if (open) res.writeHead(200, { "content-type": "text/event-stream" });
      const part = (delta, finish_reason = null) => open && res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
      const speak = async (words, key) => { for (let i = 0; open && i < words.length; i += 12) { part({ [key]: words.slice(i, i + 12) }); await sleep(45); } };
      await sleep(300);
      await speak(think, "reasoning_content");
      await speak(say, "content");
      calls.forEach((c, index) => part({ tool_calls: [{ index, id: `call_${Date.now()}_${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] }));
      part({}, calls.length ? "tool_calls" : "stop");
      if (open) res.end("data: [DONE]\n\n");
      free();
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return { asked, status, port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { port, asked } = await router(Number(process.argv[2] || 0), process.argv[3]);
  console.log(`http://127.0.0.1:${port}/v1 ${MODEL}`);
  process.once("SIGTERM", () => { console.log(asked.join("\n")); process.exit(); }); // what it was asked, in order
}
