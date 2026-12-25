// What the agent says while it works is on screen one note at a
// time: each thing it writes between tool calls shows when it is
// said and stays until the next one takes its place, also when a subagent's
// report or a notice arrives in between, and streamed text never blinks out
// while it is committed. Once the turn is done, everything before its answer
// folds into one line that opens to all of it, in order. The line
// for shortening the history says what happens and shows no clock: the turn's
// own line keeps the turn's time.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const SID = "ses_2b7e91c04d5a";
const open = (p) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${SID}', { pane: m.workspace.focused() }))`);
const SAID = [
  "Found it: the parser skips the last line when the file has no trailing newline.",
  "Fixed the off-by-one; all 14 parser tests pass now.",
  "Done: the parser keeps the last line.",
];
const transcript = (p) => p.eval(`document.querySelector('.pane.focused .transcript')?.textContent ?? ''`);

run(async () => {
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 375, 812, true]]) {
    await mock("/__mock/reset");
    const ws = await wsClient("harness test");
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2 : 1);
    await signIn(p, `Harness ${label}`);
    await p.theme(label === "phone" ? "dark" : "light");
    await open(p);
    await sleep(1200);

    // Every frame: a sentence that has been on screen leaves only when a later
    // one is there in its place, and two notes are never up together.
    await p.eval(`(() => {
      const said = ${JSON.stringify(SAID)};
      window.__seen = {}; window.__lost = []; window.__both = 0;
      const tick = () => {
        // Until the turn is over: then the work before the answer folds on purpose.
        const busy = !!document.querySelector('.pane.focused .send-btn.stop');
        if (busy) window.__ran = true;
        else if (window.__ran) return;
        const t = document.querySelector('.pane.focused .transcript')?.textContent ?? '';
        const here = said.map((s) => t.includes(s));
        if (here[0] && here[1]) window.__both++;
        said.forEach((s, i) => {
          if (here[i]) window.__seen[s] = true;
          else if (window.__seen[s] && !here.some((on, j) => on && j > i) && !window.__lost.includes(s)) window.__lost.push(s);
        });
        requestAnimationFrame(tick);
      };
      tick();
      return 1;
    })()`);
    await ws.rpc("mock_harness", { narrate: SID, gap: 450 });
    // Capture when the second sentence arrives, even if it never reaches the screen.
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${SID}'].entries.some(e => e.kind === 'assistant' && e.content.some(p => p.text === ${JSON.stringify(SAID[1])})))`, 15000);
    await p.shot(`${SHOTS}/harness-midturn-${label}.png`);
    await p.waitFor(`window.__ran && !document.querySelector('.pane.focused .send-btn.stop')`, 15000);
    await sleep(800);

    const seen = await p.eval(`Object.keys(window.__seen)`);
    check(seen.length === SAID.length, `${label}: all ${SAID.length} things the agent said were shown`, { seen: seen.length, never: SAID.filter((s) => !seen.includes(s)) });
    const lost = await p.eval(`window.__lost`);
    check(lost.length === 0, `${label}: a note left only when the next thing said took its place, never for a frame in between (report, notice)`, lost);
    const both = await p.eval(`window.__both`);
    check(both === 0, `${label}: one note at a time while the agent worked`, both);
    // Done: the answer stays, the way to it is one line that opens to all of it.
    check((await transcript(p)).includes(SAID[2]), `${label}: the answer is on screen after the turn`);
    check(!(await transcript(p)).includes(SAID[0]), `${label}: …what came before it folded into one line`);
    await p.eval(`[...document.querySelectorAll('.pane.focused .turn-fold-head')].at(-1)?.click()`);
    await sleep(300);
    const text = await transcript(p);
    for (const s of SAID) check(text.includes(s), `${label}: opened, it is all there: "${s.slice(0, 44)}…"`);
    const steps = await p.eval(`document.querySelectorAll('.pane.focused .transcript .work-step .tool-head').length`);
    check(steps === 5, `${label}: …with a row for each of its five tool calls (${steps})`);
    // The words come in order around the groups: said, steps, report, said, steps.
    const order = await p.eval(`(() => {
      const t = document.querySelector('.pane.focused .transcript').textContent;
      return ${JSON.stringify(SAID)}.map((s) => t.indexOf(s));
    })()`);
    check(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], `${label}: in the order they were said`, order);
    await p.shot(`${SHOTS}/harness-narration-${label}.png`);

    // Shortening the history late in a long turn: the header says what happens, on a phone the turn's own line or the
    // one over the message box, never both. A clock there starts when the shortening does, not with the turn.
    await ws.rpc("mock_harness", { compacting: SID, after: 4000, for: 3000 });
    const says = `[...document.querySelectorAll('.pane.focused :is(.state-words, .turn-fold-now)')].filter((e) => e.textContent === 'Shortening the chat history')`;
    await p.waitFor(`${says}.length`, 9000);
    await sleep(2000);
    const line = await p.eval(`${says}.map((e) => { const l = e.closest('.state-line, .work-head'); return [l.closest('.pane-head') ? 'header' : l.closest('.composer-dock') ? 'dock' : 'turn', parseInt(l.querySelector('.state-since, .turn-time')?.textContent ?? 0)]; })`);
    // Counted from the turn's start a clock would read 6s or more.
    check((mobile ? /^(turn|dock)$/ : /^header(,turn)?$/).test(line.map(([where]) => where).join()) && line.every(([, secs]) => secs <= 4),
      `${label}: "Shortening the chat history" is named in one place, with no clock that began with the turn (4s earlier)`, line);
    await p.shot(`${SHOTS}/harness-compacting-${label}.png`);
    await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`, 8000);

    // A `read` of several files is named by its files on its card.
    const several = await p.eval(`__mod('lib/tools.ts').then(m => [
      m.toolSummary('read', { paths: ['src/a.py', 'docs/b.md'] }),
      m.toolSummary('read', { path: 'a.py', paths: ['b.py', 'a.py'] }),
      m.toolSummary('read', { path: 'a.py' }),
    ])`);
    check(
      JSON.stringify(several) === JSON.stringify(["src/a.py, docs/b.md", "a.py, b.py", "a.py"]),
      `${label}: a read of several files shows them all on its card`,
      several,
    );

    console.log("errors", p.errors);
    check(!p.errors.length, `${label}: no page errors`, p.errors);
    ws.close();
    await p.close();
  }
  finish();
});
