// The live status never sticks: lost end events, a snapshot crossing a turn's
// last events, a reconnect mid-turn, coming back from the background. It is the
// running turn's own line in the conversation (on a phone the one above the composer
// has its words when that is scrolled away) and the words in the header. It never says
// "Getting ready", which is what these checks watch.
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const SID = "ses_2b7e91c04d5a";
const open = (p) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${SID}', { pane: m.workspace.focused() }))`);
/** The live status: the line above the composer, or the running turn's own in the conversation (what it had finished before has one too, hidden with nothing to hide). */
const LIVE = ".pane.focused .activity, .pane.focused .turn-fold.live .work-head:not([hidden])";
const line = (p) =>
  p.eval(`(() => { const a = document.querySelector('.pane.focused .activity') ?? document.querySelector('.pane.focused .turn-fold.live .work-head:not([hidden])'); return a && { verb: a.querySelector('.state-words, .turn-fold-now')?.textContent ?? '', time: a.querySelector('.state-since, .turn-time')?.textContent ?? '' }; })()`);
const heading = (p) => p.eval(`document.querySelector('.pane.focused .head-state')?.title ?? ''`);
const busy = (p) => p.eval(`!!document.querySelector('.pane.focused .send-btn.stop')`);
/** Wait until the line is gone, from the header too, and the composer is idle again; ms taken, or -1. */
async function settles(p, within) {
  const t0 = Date.now();
  while (Date.now() - t0 < within) {
    if (!(await line(p)) && !(await heading(p)) && !(await busy(p))) return Date.now() - t0;
    await sleep(250);
  }
  return -1;
}
async function send(p, text) {
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type(text);
  await p.key("Enter", "Enter", 0, 13);
}
/**
 * From here on (the first one is painted already), for every painted frame: where the last question, its answer and
 * the line of a turn at work stand, and what the line says.
 */
const watch = (p) => p.eval(`new Promise((ready) => {
  const root = document.querySelector('.pane.focused .transcript'), seen = window.__seen = [];
  const box = (s) => { const r = [...root.querySelectorAll(s)].at(-1)?.getBoundingClientRect(); return r?.height ? [r.top, r.height] : null; };
  __paints(() => {
    const f = { ask: box('.msg-user'), said: box('.msg-assistant'), line: box('.turn-fold.live .work-head:not([hidden])'), says: [...root.querySelectorAll('.turn-fold.live .turn-fold-now')].at(-1)?.textContent ?? '' };
    if (JSON.stringify(f) !== JSON.stringify(seen.at(-1))) seen.push(f);
    ready();
    return window.__seen !== seen;
  });
})`);
/**
 * Nobody wrote anything: what is read stays. The line of the work that begins takes its own place and no more (none,
 * where the reader is held at an answer's first line: `held`), in the one step it comes with, its words in it. The
 * answer is there in every frame.
 */
const stays = (seen, held) => {
  const rest = seen[0], lines = seen.filter((f) => f.line), place = held ? 1 : lines[0]?.line[1] + 17;
  const near = (a, b, px) => !!a && !!b && Math.abs(a[0] - b[0]) < px;
  return lines.length > 0 && !rest.line && seen.every((f) => f.line
    ? f.says && f.line[1] > 20 && ["line", "ask", "said"].every((k) => near(f[k], lines[0][k], 1)) && near(f.ask, rest.ask, place) && near(f.said, rest.said, place)
    : near(f.ask, rest.ask, 1) && near(f.said, rest.said, 1));
};
/** Wait for the assistant's reply to be streaming on screen. */
const streaming = async (p) => {
  await p.eval(`__mod('lib/store.ts').then((m) => { window.__st = m.state; return 1; })`);
  await p.waitFor(`window.__st.sessions['${SID}']?.streaming?.content?.some((x) => x && x.type === 'text' && x.text.length > 20)`, 15000);
};

run(async () => {
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 375, 812, true]]) {
    await mock("/__mock/reset");
    const ws = await wsClient("stuck test");
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2 : 1);
    // The part that draws a turn at work is still on its way when the first one begins.
    const late = [];
    p.on("Fetch.requestPaused", (e) => late.push(e.request.url));
    // (On the built page it shares a file with the list of tasks.)
    await p.send("Fetch.enable", { patterns: ["*/chat/LiveNotes.tsx*", "*/TaskLedger-*"].map((urlPattern) => ({ urlPattern })) });
    await signIn(p, `Stuck ${label}`);
    await p.theme("dark");
    await open(p);
    await sleep(1200);

    // 1. A turn that ends where no one hears it: the chat must not stay busy.
    await watch(p);
    await ws.rpc("mock_composer", { stall: SID });
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`, 4000);
    await sleep(600);
    const rest = await p.eval(`window.__seen`);
    check(late.length > 0 && rest.length === 1 && rest[0].said && !rest[0].line, `${label}: taken up again before the part that draws a turn at work is here, the chat stays as it was in every frame`, { late: late.length, rest });
    await p.send("Fetch.disable");
    await p.waitFor(`document.querySelector('${LIVE}')`, 4000);
    // (What the line says is a part of the app that loads with the first turn at work: the line comes with it.)
    await p.waitFor(`document.querySelector('.pane.focused :is(.activity .state-words, .turn-fold.live .turn-fold-now)')?.textContent`, 2000).catch(() => {});
    // (As it is painted: what is changed is laid out and put right with the next frame.)
    const place = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => { const r = document.querySelector('${LIVE}').getBoundingClientRect(); done([r.top, r.height]); })))`;
    const first = await line(p), stood = await p.eval(place);
    await sleep(2500);
    const moved = (await p.eval(place)).map((v, i) => Math.abs(v - stood[i]));
    // No message started this run: the chat's last words were the check of its own reply.
    check((await heading(p)) === (mobile ? "" : "Working"), `${label}: …so says the header of a computer, and a phone's has only the name`, await heading(p));
    check(first?.verb === "Working" && stood[1] > 20 && moved.every(d => d < 1), `${label}: lost end — the live line holds its place and says the agent is at work`, { ...first, stood, moved });
    const seen = await p.eval(`window.__seen`);
    check(stays(seen), `${label}: a turn that nobody's message began moves nothing that is read, in any frame`, seen);
    check(!(await p.eval(`/Getting ready/i.test(document.querySelector('.pane.focused').textContent)`)), `${label}: "Getting ready" shows nowhere`);
    check(await busy(p), `${label}: …the stop button shows the chat is busy`);
    await p.shot(`${SHOTS}/stuck-quiet-${label}.png`);
    const took = await settles(p, 26000);
    check(took >= 0, `${label}: lost end — the line goes and the composer is idle again (${took >= 0 ? `${Math.round((took + 4400) / 100) / 10}s after it showed` : "still stuck after 30s"})`);
    await p.shot(`${SHOTS}/stuck-recovered-${label}.png`);

    // 2. Back from the background: checked at once, no waiting.
    await watch(p);
    await ws.rpc("mock_composer", { stall: SID });
    await p.waitFor(`document.querySelector('${LIVE}')`, 4000);
    await sleep(600);
    const again = await p.eval(`window.__seen`);
    check(stays(again), `${label}: …nor does the next one`, again);
    await p.eval(`window.__seen = null; document.dispatchEvent(new Event('visibilitychange'))`);
    const back = await settles(p, 4000);
    check(back >= 0, `${label}: back in front — corrected at once (${back}ms)`);

    // …and so after an answer that is just done: a short one, and a long one the reader is held at the first line of.
    const long = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}. ${"The reconnect test passed on every run. ".repeat(3)}`).join("\n\n");
    for (const [held, text] of [[false, "It took about a minute."], [true, long]]) {
      await ws.rpc("mock_stream_delta", { session_id: SID, prompt: "How long did it take?", text });
      await p.waitFor(`document.querySelector('.pane.focused .work-stream')?.textContent.includes(${JSON.stringify(text.slice(-20))})`);
      await sleep(600);
      await ws.rpc("mock_stream_delta", { session_id: SID, finish: true });
      await settles(p, 4000);
      await sleep(400);
      check(await p.eval(`!!document.querySelector('.pane.focused .jump-latest')`) === held, `${label}: ${held ? "a long answer is held at its first line" : "a short answer stands at the chat's end"}`);
      await watch(p);
      await ws.rpc("mock_composer", { stall: SID });
      await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`, 4000);
      await sleep(900);
      const then = await p.eval(`window.__seen`);
      check(stays(then, held), `${label}: …and stays when something takes the chat up again`, then);
      await p.shot(`${SHOTS}/stuck-again-${held ? "held" : "short"}-${label}.png`);
      await p.eval(`window.__seen = null; document.dispatchEvent(new Event('visibilitychange'))`);
      check((await settles(p, 4000)) >= 0, `${label}: …until that is over`);
    }

    if (label === "desktop") {
      // 3. A real turn whose last events are lost (muted mid-stream, unmuted after it ended).
      await send(p, "Quick question about the reconnect test");
      await streaming(p);
      await ws.rpc("mock_composer", { mute: { session_id: SID, on: true } });
      await sleep(7000);
      await ws.rpc("mock_composer", { mute: { session_id: SID, on: false } });
      const lost = await settles(p, 26000);
      check(lost >= 0, `desktop: a turn's lost ending is caught (${lost}ms after the server finished)`);
      const answered = await p.eval(`document.querySelectorAll('.pane.focused .transcript .msg-user').length`);
      check(answered > 0, "desktop: the reply is there after the check");

      // 4. A snapshot that left before the turn ended and lands after it: not the last word.
      await ws.rpc("mock_composer", { slow_snapshots: 20000 });
      await send(p, "Another quick question about the reconnect test");
      await streaming(p);
      const mark = ws.events.length;
      const asked = Date.now();
      await ws.rpc("mock_composer", { resync: true });
      await sleep(400);
      await ws.rpc("mock_composer", { slow_snapshots: 0 }); // only the resync's snapshot is late
      const ended = () => ws.events.slice(mark).some((e) => e.type === "session_updated" && e.session.id === SID && e.session.status === "idle");
      while (!ended() && Date.now() - asked < 19000) await sleep(200);
      // (What has just come is drawn a moment later.)
      const showed = ended() ? await settles(p, 2000) : -1;
      check(showed >= 0 && Date.now() - asked < 20000, "desktop: the turn ended (and showed so) while the resync's snapshot was on its way", { showed, after: Date.now() - asked });
      await sleep(Math.max(0, asked + 23000 - Date.now())); // the stale snapshot landed ~3s ago
      const after = { line: await line(p), busy: await busy(p) };
      check(!after.line && !after.busy, "desktop: a snapshot older than the turn's end doesn't leave the chat busy", after);

      // 5. The connection drops mid-turn and the turn ends while it's down.
      await send(p, "One more question about the reconnect test");
      await streaming(p);
      await fetch(MOCK + "/__mock/drop", { method: "POST" });
      const recon = await settles(p, 20000);
      check(recon >= 0, `desktop: reconnect mid-turn ends idle (${recon}ms)`);

      // 6. A resync mid-stream keeps the clocks running ("Thinking · 6s" doesn't drop back to nothing).
      const ws2 = await wsClient("stuck test, after the drop"); // the drop closed ours too
      await send(p, "Stream the long answer about the reconnect test");
      await p.eval(`__mod('lib/store.ts').then((m) => { window.__st = m.state; return 1; })`);
      await p.waitFor(`window.__st.sessions['${SID}']?.streaming?.content?.some((x) => x && x.type === 'thinking' && x.text.length > 40)`, 15000);
      const clocks = () => p.eval(`(() => { const s = window.__st.sessions['${SID}'].streaming; return s ? { started: s.startedAt, think: s.thinkStart ?? null } : null; })()`);
      const before = await clocks();
      await ws2.rpc("mock_composer", { resync: true });
      await sleep(900);
      const kept = await clocks();
      check(!!before?.think && kept?.started === before.started && kept?.think === before.think, "desktop: a resync mid-stream keeps the stream's clocks", { before, kept });
      await p.eval(`document.querySelector('.pane.focused .send-btn.stop')?.click()`);
      check((await settles(p, 8000)) >= 0, "desktop: stopping it ends idle");
      ws2.close();
    }
    console.log("errors", p.errors);
    check(!p.errors.length, `${label}: no page errors`, p.errors);
    ws.close();
    await p.close();
  }
  finish();
});
