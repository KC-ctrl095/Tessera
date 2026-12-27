// Around the message box: what is pressed twice, where a question stands once it is sent, how a table begins and what it
// is once it is complete, the way back to the end, how much of a big file has left, an approval in a low tile and the keys
// for the next one, and the order of what waits.
import { SHOTS, check, device, finish, menuPick, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const PANE = ".pane.focused";
const mid = (p, expr) => p.eval(`(() => { const e = ${expr}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
const one = (sel) => `document.querySelector('${PANE} ${sel}')`;

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const ws = await wsClient("box checks");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Desktop");
  const chat = async (title) => {
    const id = (await ws.rpc("create_session", { title })).result.id;
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`${one(".composer textarea")} && __mod('lib/store.ts').then(m => m.state.sessions['${id}']?.loaded)`);
    await sleep(300);
    return id;
  };
  const say = async (text) => {
    await p.click(`${PANE} .composer textarea`);
    await p.type(text);
    await p.key("Enter", "Enter", 0, 13);
  };
  const idle = (id) => p.waitFor(`__mod('lib/store.ts').then(m => !m.isBusy(m.state.sessions['${id}'].info))`, 15000);

  console.log("— Stop pressed twice");
  for (const [name, w, h, touch] of [["computer", 1440, 900, false], ["phone", 412, 915, true], ["narrow tile", 250, 700, true]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    const id = await chat(`Stop on a ${name}`);
    await ws.rpc("send", { session_id: id, content: [{ type: "text", text: "please stream a long answer" }] });
    await p.waitFor(`${one(".send-btn.stop:not(:disabled)")}`);
    await sleep(600);
    const at = await mid(p, one(".send-btn.stop")), press = () => p[touch ? "tap" : "mouse"](at.x, at.y);
    // What is under the finger from the first press on, however late the next one comes, and whether Stop outlives the work.
    await p.eval(`window.under = []; window.idle = 0; window.watching = true; __mod('lib/store.ts').then(m => (function look() { const b = document.elementFromPoint(${at.x}, ${at.y})?.closest('button');
      if (!m.isBusy(m.state.sessions['${id}'].info) && ${one(".send-btn.stop")}) idle++;
      under.push(b ? b.ariaLabel + (b.disabled ? ' (off)' : '') : ''); if (watching) requestAnimationFrame(look); })())`);
    await press();
    await idle(id);
    for (const ms of [0, 700, 900]) { await sleep(ms); await press(); }
    await sleep(300);
    const under = [...new Set(await p.eval("watching = false, under"))];
    check(under.every((l) => !l || l === "Stop"), `${name}: only the text comes where Stop was pressed, never another button`, under);
    check(await p.eval(`!document.querySelector('.composer.recording, .composer.conversation') && !${one(".composer textarea")}.value`), `${name}: pressed again and again there, nothing starts`);
    check((await p.eval("idle")) < 2, `${name}: Stop goes with the work: none stands there once it is over`, await p.eval("idle"));
    await p.waitFor(`${one(".voice-call")}`, 3000).catch(() => {});
    check(await p.eval(`!!${one(".voice-call")}`), `${name}: a moment later the voice button is back`);
  }

  console.log("— Enter");
  // (Android names the key of a real keyboard; for one on the screen `code` is empty.)
  for (const [name, w, h, touch, code, sends] of [["the keyboard on a phone's screen", 412, 915, true, "", false], ["a real one at a phone", 412, 915, true, "Enter", false],
    ["the keyboard on a tablet's screen", 822, 1316, true, "", false], ["a real one at a tablet", 822, 1316, true, "Enter", true], ["a computer's", 1440, 900, false, "Enter", true]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await chat(`Enter ${w}`);
    await p.click(`${PANE} .composer textarea`);
    await p.type("one line");
    await p.key("Enter", code, 0, 13);
    await sleep(300);
    const got = await p.eval(`({ box: ${one(".composer textarea")}.value, sent: document.querySelectorAll('${PANE} .msg-user').length })`);
    check(sends ? got.box === "" && got.sent === 1 : got.box === "one line\n" && !got.sent, `${name}: Enter ${sends ? "sends" : "begins a new line, and nothing is sent half written"}`, got);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.setDraft(m.workspace.focused(), ''))`);
  }
  await p.viewport(1440, 900);

  console.log("— Tab goes on past the chat");
  await chat("Tab");
  const walk = async (from, mods) => {
    await p.eval(`${from}.focus()`);
    const been = [];
    for (let i = 0; i < 8 && !been.includes("beyond"); i++) {
      await p.key("Tab", "Tab", mods, 9);
      been.push(await p.eval(`(() => { const e = document.activeElement; return e.matches('.composer textarea') ? 'the box' : e.closest('${PANE}') ? 'the chat' : e === document.body ? 'the end' : 'beyond'; })()`));
    }
    return been;
  };
  const on = await walk(one(".composer textarea"), 0), back = await walk(`[...document.querySelectorAll('${PANE} .pane-head button')].find((b) => b.offsetWidth)`, 8);
  check(on.at(-1) === "beyond" && !on.includes("the box"), "after its last button comes what follows, not the box again", on);
  check(back.at(-1) === "beyond" && !back.includes("the box"), "…and before its first one what stands before it", back);

  console.log("— the stop of a dictation");
  await p.eval(`(() => {
    window.SpeechRecognition = class { static async available() { return 'available'; } start() {} stop() { this.onend?.(); } abort() {} };
    window.SpeechSynthesisUtterance = class {};
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { getVoices: () => [{ localService: true, lang: 'en-US', name: 'Offline test voice (Natural)' }],
      speak() {}, cancel() {}, addEventListener() {}, removeEventListener() {} } });
  })()`);
  // Its button has the square of Stop, and is pressed twice like that: after nothing was heard, and after some words were.
  for (const words of ["", "water the beds"]) {
    const what = words ? "with words" : "with nothing heard";
    await chat(`Dictated ${what}`);
    const mic = await mid(p, one(".mic-btn"));
    await p.mouse(mic.x, mic.y);
    await p.mouse(mic.x, mic.y);
    await sleep(900);
    check(await p.eval(`${one(".voice-status")}?.dataset.phase === 'listening'`), `${what}: a double click on the microphone begins one, and ends none`);
    const at = await mid(p, one(".mic-btn"));
    // (The box of a new chat stands in the middle and grows by a line, up and down.)
    check(Math.abs(at.x - mic.x) < 1 && Math.abs(at.y - mic.y) < 30, `${what}: its button stays where it was pressed`, { mic, at });
    if (words) await p.eval(`__mod('lib/workspace.ts').then(m => m.setDraft(m.workspace.focused(), '${words}'))`);
    for (const ms of [0, 60, 300]) { await sleep(ms); await p.mouse(at.x, at.y); }
    await sleep(500);
    const after = await p.eval(`({ on: !!${one(".voice-status")}, box: ${one(".composer textarea")}.value, sent: document.querySelectorAll('${PANE} .msg-user').length })`);
    check(!after.on && after.box === words && !after.sent, `${what}: pressed again, it neither listens nor sends`, after);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.setDraft(m.workspace.focused(), ''))`);
    await p.waitFor(`${one(".mic-btn:enabled")} && ${one(".voice-call:enabled")}`, 4000);
  }

  console.log("— the End of a talk");
  await chat("A talk");
  await p.waitFor(`${one(".voice-call:enabled")} && ${one(".mic-btn:enabled")}`);
  await p.click(`${PANE} .voice-call`);
  await p.waitFor(`${one(".voice-status")}?.dataset.phase === 'listening'`);
  // What listens, frame by frame from the press on, with the time since then.
  await p.eval(`window.heard = []; (() => { const b = ${one('.voice-status [aria-label="End voice conversation"]')}; b.click(); const t0 = performance.now();
    (function look() { const t = performance.now() - t0; heard.push([t, !!${one(".voice-call:enabled, .mic-btn:enabled, .voice-status")}, !!${one(".send-btn")}]); if (t < 1800) requestAnimationFrame(look); })(); })()`);
  await sleep(1900);
  const heard = await p.eval("heard");
  const early = heard.filter((f) => f[1] && f[0] > 50 && f[0] < 900);
  check(heard.length > 20 && !early.length, "for a second after End nothing takes a press that would listen again", early[0]);
  check(heard.filter((f) => f[0] > 50).every((f) => f[2]), "…with a button in its place all that time");
  check(await p.eval(`!!${one(".voice-call:enabled")} && !!${one(".mic-btn:enabled")}`), "…and then both are back");

  console.log("— another chat in the tile");
  // (Both have messages: an empty chat's start page has a message box of its own.)
  const [half, next] = await Promise.all(["Half written", "Nothing written"].map(async (title) => (await mock("/__mock/draw-chat", { title, turns: [{ q: "Which bed first?", answer: "The upper one." }] })).session.id));
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${half}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`${one(".md-answer")}?.textContent.includes('The upper one.')`);
  await p.click(`${PANE} .composer textarea`);
  await p.type("Water the");
  await p.waitFor(one(".send-btn:enabled[aria-label=Send]"));
  const came = await p.eval(`__mod('lib/workspace.ts').then(async (m) => {
    const t0 = performance.now(), since = () => Math.round(performance.now() - t0);
    m.openSession('${next}', { pane: m.workspace.focused() });
    while (since() < 900 && !${one(".voice-call:enabled")}) await new Promise(requestAnimationFrame);
    return since();
  })`);
  check(came < 500, "it has its own buttons at once, not for a second those of the chat before it", came);

  console.log("— where a question stands, and a table");
  const asked = await chat("A question");
  for (let i = 0; i < 2; i++) {
    await say("tell me about the garden");
    await p.waitFor(`document.querySelectorAll('${PANE} .msg-user').length > ${i}`);
    await sleep(500);
    await idle(asked);
  }
  await p.eval(`window.seen = { tops: [], raw: 0, cols: [], shrank: 0, done: [] }; window.watching = true; (function look() {
    const pane = document.querySelector('${PANE}'), own = [...pane.querySelectorAll('.msg-user .bubble')].at(-1), box = pane.querySelector('.transcript').getBoundingClientRect();
    if (/stream it/.test(own?.textContent)) seen.tops.push([performance.now(), Math.round(own.getBoundingClientRect().top - box.top), !!pane.querySelector('.work-stream')?.textContent.trim()]);
    if ([...pane.querySelectorAll('.transcript p')].some(e => /^\\s*\\|/.test(e.textContent))) seen.raw++;
    const row = [...pane.querySelectorAll('.transcript table')].at(-1)?.rows[0];
    if (row) { const w = [...row.cells].map(c => Math.round(c.getBoundingClientRect().width));
      // Complete, with the next block under it: other widths once, and no other ones after that.
      if (row.closest('.table-wrap').nextElementSibling) { if (seen.done.at(-1) !== w.join()) seen.done.push(w.join()); }
      else { if (seen.cols.length && w.some((n, i) => i < w.length - 1 && n < seen.cols[i] - 1)) seen.shrank++; seen.cols = w; } }
    if (watching) requestAnimationFrame(look); })()`);
  await say("please stream it");
  await p.waitFor(`seen.tops.some(t => t[2])`, 15000);
  await sleep(500);
  const tops = await p.eval("seen.tops");
  const first = tops.findIndex((t) => t[2]), before = tops.slice(0, first).filter((t) => t[0] > tops[0][0] + 400), after = tops[first + 5] ?? tops.at(-1);
  check(before.length && Math.abs(after[1] - before.at(-1)[1]) <= 2, "the question stays where it went when the answer begins", { before: before.at(-1), after, sent: tops[0] });
  await p.waitFor(`${one(".transcript table")}`, 40000);
  await sleep(600);
  await p.shot(`${SHOTS}/box-table-written.png`);
  await idle(asked);
  await sleep(500);
  await p.eval(`${one(".transcript table")}.scrollIntoView({ block: 'center' })`);
  await p.shot(`${SHOTS}/box-table.png`);
  const table = await p.eval("window.watching = false, seen");
  check(!table.raw, "a table is a table from its first line on, never its bare text", table.raw);
  check(!table.shrank && table.cols.length > 0, "its columns only get wider while it is written", table);
  await p.reload();
  await p.waitFor(`${one(".transcript table")}`, 15000);
  await sleep(500);
  const again = await p.eval(`[...${one(".transcript table")}.rows[0].cells].map(c => Math.round(c.getBoundingClientRect().width)).join()`);
  check(table.done.length === 1 && table.done[0] === again, "complete, it takes its own widths once, the same as after a reload", { done: table.done, again });

  console.log("— the way back to the end");
  await p.eval(`${one(".transcript")}.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true }))`);
  await p.eval(`${one(".transcript")}.scrollTop -= 600`);
  await p.waitFor(`${one(".jump-latest")}`, 4000);
  await sleep(400);
  const plate = await p.eval(`(() => { const b = ${one(".jump-latest")}, r = b.getBoundingClientRect(), box = document.querySelector('${PANE} .composer').getBoundingClientRect(), beside = document.elementFromPoint(r.left - 30, r.top + r.height / 2);
    return { h: r.height, w: r.width, gap: box.top - r.bottom, clear: !!beside?.closest('.transcript'), image: getComputedStyle(b).backgroundImage, around: getComputedStyle(b.parentElement).backgroundImage }; })()`);
  check(plate.h <= 44 && plate.w < 240 && plate.gap >= 4 && plate.clear && plate.image === "none" && plate.around === "none", "it is a small plate over the box, and what is beside it is the chat", plate);
  await p.shot(`${SHOTS}/box-latest.png`);

  console.log("— a long recording on a slow line");
  await chat("A recording");
  await mock("/__mock/slow?bytes=650000");
  await p.eval(`(() => { const files = new DataTransfer(); files.items.add(new File([new Uint8Array(3_000_000)], 'recording.wav', { type: 'audio/wav' }));
    const input = ${one(".composer input[type=file][multiple]")}; input.files = files.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await p.waitFor(`${one(".composer .attachment-x")}`, 15000);
  await p.eval(`window.steps = []; window.watching = true; (function look() { const s = ${one(".item-user .msg-state")}?.innerText.trim() ?? '';
    if (steps.at(-1) !== s) steps.push(s); if (watching) requestAnimationFrame(look); })()`);
  // (How much of it the two systems take on their own differs from run to run, up to all of it: what the line has left to do is played.)
  await p.eval(`(() => { const line = (is) => void Object.defineProperty(WebSocket.prototype, 'bufferedAmount', is), was = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'bufferedAmount'), from = performance.now();
    window.realLine = () => line(was);
    line({ configurable: true, get: () => Math.max(0, 4_000_000 - 700 * (performance.now() - from)) }); })()`);
  await say("listen to this");
  await p.waitFor("steps.some(s => /\\d%/.test(s))", 12000).catch(() => {});
  await p.shot(`${SHOTS}/box-sending.png`);
  await p.waitFor(`${one(".item-user")} && !${one(".item-user.unsent")}`, 60000);
  await mock("/__mock/slow");
  await sleep(300);
  const steps = await p.eval("realLine(), watching = false, steps"), shares = steps.map((s) => Number(/^Sending (\d+)%$/.exec(s)?.[1])).filter(Boolean);
  check(shares.length > 4 && shares.every((n, i) => n < 100 && n >= (shares[i - 1] ?? 1)), "while it leaves, it says how much of it has gone, and never less than before", steps);
  check(steps.at(-1) === "", "…and nothing any more once it is there", steps.at(-1));

  console.log("— an approval in a low tile, and the next one");
  // It comes where there is room for more; then the tile gets smaller, with a command of two lines and three messages for
  // later, down to what a full tablet has.
  const id = await chat("Approvals");
  await say("delete the old previews");
  await p.waitFor(`${one(".approval [data-answer=deny]")}`, 15000);
  const waiting = (await ws.rpc("get_session", { session_id: id })).result.approvals[0];
  for (const text of ["one", "two", "three"]) await ws.rpc("send", { session_id: id, content: [{ type: "text", text }], delivery: "follow_up" });
  await p.waitFor(`document.querySelectorAll('${PANE} .qcard').length === 3`);
  await p.eval(`__mod('lib/store.ts').then(m => m.setState('sessions', '${id}', 'approvals', (l) => l.map(a => ({ ...a, arguments: { ...a.arguments, command: 'sleep 2; node --test 2>&1 | tail -25' } }))))`);
  for (const [name, w, h, touch] of [["low", 1000, 400, false], ["small", 262, 392, true], ["between", 210, 392, true], ["narrow", 126, 392, true]]) {
    await p.viewport(1440, 900);
    await sleep(500);
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await sleep(600);
    const look = () => p.eval(`(() => { const pane = document.querySelector('${PANE}'), card = pane.querySelector('.approval'), exact = card.querySelector('.need-exact'), title = card.querySelector('.need-title');
      const at = (x, y) => document.elementFromPoint(x, y), words = exact.getBoundingClientRect(), box = card.getBoundingClientRect();
      const free = (b) => { const r = b.getBoundingClientRect(), on = (x, y) => at(x, y)?.closest('button') === b;
        return on(r.left + 4, r.top + 4) && on(r.right - 4, r.bottom - 4) && b.scrollWidth <= b.clientWidth; };
      const answers = [...card.querySelectorAll('[data-answer]')].filter(b => b.offsetWidth), back = pane.querySelector('.qcard [aria-label="Remove"]');
      return { answers: answers.map(b => b.innerText), cut: answers.filter(b => !free(b)).length, under: at(box.x + 20, box.bottom - 3)?.className, title: title.offsetHeight,
        seen: [words.top + 12, words.bottom - 12].filter(y => at(words.x + 20, y) === exact).length, whole: exact.clientHeight >= exact.scrollHeight,
        first: title.contains(at(title.getBoundingClientRect().right - 8, title.getBoundingClientRect().top + 9)), on: getComputedStyle(card, '::after').content === '"Goes on below"',
        later: back?.offsetWidth ? free(back) : getComputedStyle(pane.querySelector('.qhead') ?? pane, '::after').content !== 'none' && Number(pane.querySelector('.qhead')?.dataset.count) }; })()`);
    let tile = await look();
    check(tile.answers.length >= (w > 260 ? 3 : 2) && !tile.cut && /need-actions|need-card/.test(tile.under), `${name} tile: its answers are whole and free, with nothing of its words under them`, tile);
    if (name === "narrow") {
      // There what it is for is the first of its words, and all of them scroll.
      check(tile.first && tile.on, "narrow tile: it begins with what it is for, and says that it goes on", tile);
      await p.shot(`${SHOTS}/box-narrow-top.png`);
      await p.eval(`(() => { const card = ${one(".approval")}, end = (part) => card.querySelector(part).getBoundingClientRect(); card.scrollTop += end('.need-exact').bottom - end('.need-actions').top; })()`);
      await sleep(300);
      tile = await look();
      check(!tile.on && !tile.cut, "narrow tile: …until the command's end is there, over the answers", tile);
    }
    check(tile.whole && tile.seen === 2 && (!tile.title || tile.title >= 18), `${name} tile: the command is there with every line, and what it is for`, tile);
    if (w > 200) check(await p.eval(`${one(".composer textarea")}.offsetWidth >= 44`), `${name} tile: there is a place to tap for writing`);
    check(tile.later === true || tile.later === 3, `${name} tile: what waits for later can be taken back, or makes room and says how much it is`, tile.later);
    await p.shot(`${SHOTS}/box-${name}.png`);
  }
  await p.viewport(1440, 900);
  for (let i = 0; i < 3; i++) await ws.rpc("dequeue", { session_id: id, index: 0 });
  await p.eval(`__mod('lib/store.ts').then(m => m.applyEvent(${JSON.stringify({ type: "approval_requested", session_id: id, request: { ...waiting, id: "next-one", summary: "ls previews" } })}))`);
  await sleep(300);
  await p.eval(`document.activeElement?.blur()`);
  await p.eval(`${one(".approval")}.querySelector('[data-answer=allow]').closest('.need-card').focus()`);
  await p.key("n", "KeyN", 0, 78);
  await p.waitFor(`document.querySelectorAll('${PANE} .approval').length === 1`, 8000);
  await sleep(300);
  check(await p.eval(`!!document.activeElement?.closest('.approval')`), "answered by key, the next one has the keyboard", await p.eval(`document.activeElement?.className`));
  check(await p.eval(`${one(".composer textarea")}.value === ''`), "…and no letter of it lands in the box");
  // An answer written over a card that waits (a helper asks, the agent goes on) pushes it nowhere.
  await p.viewport(1000, 480);
  const both = await chat("A helper asks");
  await ws.rpc("send", { session_id: both, content: [{ type: "text", text: "please stream a long answer" }] });
  await p.waitFor(`${one(".send-btn.stop:not(:disabled)")}`);
  await p.eval(`__mod('lib/store.ts').then(m => m.applyEvent(${JSON.stringify({ type: "approval_requested", session_id: both, request: { ...waiting, id: "of-a-helper", helper: "Research" } })}))`);
  await p.waitFor(`${one(".approval")} && ${one(".work-stream")}?.textContent.length > 20`, 15000);
  await sleep(300);
  await p.eval(`window.out = []; window.watching = true; (function look() { const b = ${one(".approval [data-answer=allow]")}?.getBoundingClientRect(), v = ${one(".transcript")}.getBoundingClientRect();
    if (!b || b.top < v.top || b.bottom > v.bottom + 1) out.push(Math.round((b?.bottom ?? 0) - v.bottom)); if (watching) requestAnimationFrame(look); })()`);
  await p.waitFor(`${one(".transcript")}.scrollHeight - ${one(".transcript")}.clientHeight > 200`, 30000);
  await sleep(1500);
  const out = await p.eval("watching = false, out"), written = await p.eval(`${one(".transcript")}.scrollHeight - ${one(".transcript")}.clientHeight`);
  check(!out.length && written > 200, "a card that waits stays in view while an answer is written over it", { out: out.slice(0, 5), written });
  await p.viewport(1440, 900);

  console.log("— the order of what waits");
  const q = await chat("A queue");
  const order = () => p.eval(`[...document.querySelectorAll('${PANE} .qcard:not(.leaving) .qtext')].map(e => e.textContent.trim()).join()`);
  await ws.rpc("send", { session_id: q, content: [{ type: "text", text: "please stream a long answer" }] });
  for (const text of ["one", "two", "three"]) await ws.rpc("send", { session_id: q, content: [{ type: "text", text }], delivery: "follow_up" });
  await p.waitFor(`document.querySelectorAll('${PANE} .qcard').length === 3`);
  await sleep(400);
  check(await p.eval(`document.querySelector('${PANE} .composer-dock').innerText.match(/After this turn/g)?.length === 1`), "when they go out is said once");
  const card = (n) => `document.querySelectorAll('${PANE} .qcard')[${n}]`;
  const grip = await mid(p, `${card(2)}.querySelector('.qgrip')`);
  if (grip) {
    await p.mouse(grip.x, grip.y);
    await menuPick(p, "Put first");
    await sleep(400);
  }
  check((await order()) === "three,one,two", "one is put first", await order());
  const from = await mid(p, `${card(0)}.querySelector('.qtext')`), to = await mid(p, card(2));
  await p.down(from.x, from.y);
  for (let i = 1; i <= 8; i++) await p.move(from.x, from.y + (to.y + 14 - from.y) * i / 8);
  await sleep(150);
  await p.shot(`${SHOTS}/box-queue-drag.png`);
  await p.up(from.x, to.y + 14);
  await sleep(500);
  check((await order()) === "one,two,three", "dragged with the mouse it goes where it is let go", await order());
  check(await p.eval(`!getSelection().toString()`), "and no words are selected by that");
  check((await ws.rpc("get_session", { session_id: q })).result.queued.filter((m) => !m.steer).map((m) => m.text).join() === "one,two,three", "the server has the same order");
  await p.viewport(412, 915, true, 2);
  await p.waitFor(`document.querySelectorAll('${PANE} .qgrip').length === 3`);
  await sleep(400);
  const touch = (type, x, y) => p.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  const pull = async (start, shot) => {
    const end = await mid(p, card(0));
    await touch("touchStart", start.x, start.y);
    for (let i = 1; i <= 8; i++) { await touch("touchMove", start.x + i, start.y + (end.y - 14 - start.y) * i / 8); await sleep(20); }
    if (shot) await p.shot(shot);
    await touch("touchEnd");
    await sleep(500);
  };
  await pull(await mid(p, `${card(2)}.querySelector('.qtext')`));
  check((await order()) === "one,two,three", "a finger on its words moves nothing: that is how one scrolls", await order());
  const handle = await mid(p, `${card(2)}.querySelector('.qgrip')`);
  if (handle) await pull(handle, `${SHOTS}/box-queue-finger.png`);
  check((await order()) === "three,one,two" && !(await p.eval(`!!document.querySelector('.menu')`)), "by its handle a finger drags it, and no menu opens", await order());
  finish();
});
