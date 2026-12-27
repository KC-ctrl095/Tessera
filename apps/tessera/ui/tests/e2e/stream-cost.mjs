// An answer that is being written costs little and looks the same (lib/mdstream.ts `words`): plain words go on in the last
// text, in the picture that is made for them anyway, and a table or the message box is measured only when it could change.
//   1. After every piece of many made-up answers the page is the same as with the block being written rendered anew.
//   2. In the app: how many nodes change, how often the page is laid out, and what fades in, for words as they come from a
//      model; the same for a table and for letters typed into the message box.
//   3. What once went wrong: tables in a phone's width, letters that belong together, words nobody sees, the box after a smaller text.
// Env: SEED ROUNDS KIND (1 only: other answers, more of them, one kind of block)
import { check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const T = ".pane.focused .transcript", { SEED = 11, ROUNDS = 8, KIND = "" } = process.env;
const layouts = async (p) => (await p.send("Performance.getMetrics")).metrics.find((m) => m.name === "LayoutCount").value;

/** The fast way and the slow way side by side in the page, a few letters at a time. */
const sameAsAnew = (p) => p.eval(`(async () => {
  const ms = await __mod('lib/mdstream.ts');
  let seed = ${Number(SEED)};
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648, pick = (a) => a[Math.floor(rnd() * a.length)], some = (n) => 1 + Math.floor(rnd() * n);
  const plain = ['the', 'parts', 'list', 'has', 'all', 'repairs,', 'and', 'then', "don't", '“quoted”', 'word.', 'Next:', 'so', 'e.g.', '3.5', '12', '—', 'über', '日本語の文章です。', '中文，标点', '😀', '👩‍👩‍👧', 'a/b', 'x;y', 'yes!', 'why?', '50%', '#tag', '$5', 'k=v', 'a+b', '{x}', 'half-done', '·'];
  const marked = ['**bold words here**', '**bold', 'words**', '*em word*', '_under score_', 'snake_case_name', '\`code span\`', '\`open', 'close\`', '[a link](https://example.com/a_b)', '[label', 'text](http://x.y)', 'https://example.com/path?q=1&r=2', 'www.example.com', 'me@example.com', 'a@b', '~~gone words~~', '~~open', 'done~~', '5 * 3', '2 ** 3', 'a < b', '<b>tag</b>', '<span', '&amp;', 'AT&T', '\\\\*', '(see', 'this)', '***both***', '***open', '<!--', '-->', '[x]', '[ref][1]', '**', '*', '\`', '_', '~~', '<kbd>K</kbd>'];
  // How a text is cut into nodes and what fades in isn't seen. Code gets its colours, a table its widths later: those are compared by themselves.
  const shown = (box) => {
    const c = box.cloneNode(true);
    for (const k of c.querySelectorAll('pre code')) { k.textContent = k.textContent; k.className = ''; }
    for (const s of c.querySelectorAll('span:not([class])')) s.replaceWith(...s.childNodes);
    for (const t of c.querySelectorAll('table, th')) t.removeAttribute('style');
    c.normalize();
    return c.innerHTML.replace(/( +)((?:<\\/(?:strong|em|del|code|a)>)+)/g, '$2$1').replace(/ +(<\\/p>\\n?<\\/(?:blockquote|li)>)/g, '$1');
  };
  const widths = (box) => [...box.querySelectorAll('th')].map((t) => t.getBoundingClientRect().width);
  await ms.columnsPart.load();
  // Some pieces follow at once, some while the words before them still fade in, some after a pause.
  let later = 0;
  const now = performance.now.bind(performance);
  performance.now = () => now() + later;
  const out = { pieces: 0, fast: 0, bad: null };
  for (let round = 0; round < ${Number(ROUNDS)} && !out.bad; round++) {
    const share = pick([0.02, 0.1, 0.3]), step = pick([1, 6, 25]);
    const say = (n) => { let t = ''; for (let i = 0; i < n; i++) t += (rnd() < share ? pick(marked) : pick(plain)) + (i === n - 1 ? '' : rnd() < 0.02 ? '  ' : ' '); return t; };
    const lines = (n, line) => Array.from({ length: some(n) }, (_, i) => line(i));
    const blocks = {
      prose: () => lines(3, () => say(some(60))).join('\\n'),
      list: () => { const o = rnd() < 0.4, loose = rnd() < 0.2, task = rnd() < 0.2; return lines(7, (i) => (rnd() < 0.2 ? '   ' : '') + (o ? (i + 1) + '. ' : pick(['- ', '- ', '* '])) + (task ? pick(['[ ] ', '[x] ']) : '') + say(some(14)) + (rnd() < 0.1 ? '\\n  ' + say(4) : '')).join(loose ? '\\n\\n' : '\\n'); },
      quote: () => lines(3, () => '> ' + say(some(20))).join('\\n'),
      heading: () => pick(['# ', '## ', '### ']) + say(some(7)),
      table: () => { const n = 2 + some(3), bare = rnd() < 0.2, row = (k) => (bare ? '' : '| ') + Array.from({ length: k }, () => say(some(5)).replace(/\\|/g, '')).join(' | ') + (bare || rnd() < 0.1 ? '' : ' |'); return [row(n), (bare ? '' : '|') + Array(n).fill(pick(['---', ':--', '--:'])).join('|') + (bare ? '' : '|'), ...lines(6, () => row(rnd() < 0.1 ? n + 1 : rnd() < 0.1 ? n - 1 : n))].join('\\n'); },
      code: () => '\\u0060\\u0060\\u0060js\\nconst a = 1;\\n' + lines(6, () => say(some(16))).join('\\n') + '\\n\\u0060\\u0060\\u0060',
      numbers: () => pick(['2024', '12', '3.5', '1']) + pick(['. ', ') ', ' ', ': ']) + say(6),
    };
    let text = '';
    while (text.length < 1600) text += blocks[${JSON.stringify(KIND)} || pick(['prose', 'prose', 'list', 'list', 'quote', 'heading', 'table', 'code', 'numbers'])]() + '\\n\\n';
    const make = () => { const box = document.createElement('div'); box.className = 'md'; document.body.append(box); return box; };
    const a = make(), b = make(), fast = new ms.StreamRenderer(a), anew = new ms.StreamRenderer(b);
    const words = fast.words;
    fast.words = function (...x) { const ok = words.apply(this, x); out.fast += ok; return ok; };
    anew.words = () => false;
    for (let pos = 0; pos < text.length && !out.bad; out.pieces++) {
      pos = Math.min(text.length, pos + some(step));
      const src = text.slice(0, pos);
      later += pick([0, 0, 0, 20, 60, 400]);
      fast.update(src, false); anew.update(src, false);
      const x = shown(a), y = shown(b), wa = widths(a), wb = widths(b);
      let i = 0;
      if (x !== y) { while (x[i] === y[i]) i++; out.bad = { round, src: src.slice(-80), fast: x.slice(Math.max(0, i - 60), i + 80), anew: y.slice(Math.max(0, i - 60), i + 80) }; }
      // (A letter behind a space can stand a pixel closer to it when both are drawn at once.)
      else if (wa.some((w, i) => Math.abs(w - wb[i]) > 1.5)) out.bad = { round, src: src.slice(-120), fast: wa.join(), anew: wb.join() };
      if (!(pos % 13)) await new Promise((r) => setTimeout(r));
    }
    fast.update(text, true); anew.update(text, true);
    if (!out.bad && shown(a) !== shown(b)) out.bad = { round, complete: true };
    a.remove(); b.remove();
  }
  delete performance.now;
  return out;
})()`);

/** Tables as a model writes them, in a phone's width, beside the same with the columns measured after every piece. */
const sameAsMeasured = (p) => p.eval(`(async () => {
  const ms = await __mod('lib/mdstream.ts');
  let seed = 4242;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648, pick = (a) => a[Math.floor(rnd() * a.length)], some = (n) => 1 + Math.floor(rnd() * n);
  const heads = ['Part', 'No', 'Where', 'State', 'Cost', 'File', 'Owner', 'Notes', 'Day', 'What it does'];
  const words = ['the', 'door', 'hinge', 'on', 'shelf', 'ready', '12', 'tomorrow', 'missing', 'configuration', 'left', '3.5', 'box', 'workshop', 'settings.json', 'replaced', 'and', 'a', 'to be ordered', '$1,200', 'Wednesday', 'ok'];
  const make = () => { const b = document.createElement('div'); b.className = 'md md-answer streaming'; b.style.cssText = 'position: fixed; left: 0; top: 0; width: 312px'; document.body.append(b); return b; };
  const out = { tables: 80, differ: [] };
  for (let i = 0; i < out.tables; i++) {
    const n = 2 + some(3), row = (k, m) => '| ' + Array.from({ length: k }, () => Array.from({ length: some(m) }, () => pick(words)).join(' ')).join(' | ') + ' |';
    const text = '| ' + Array.from({ length: n }, () => pick(heads)).join(' | ') + ' |\\n|' + '---|'.repeat(n) + '\\n' + Array.from({ length: 2 + some(4) }, () => row(n, 3)).join('\\n');
    const a = make(), b = make(), fast = new ms.StreamRenderer(a), each = new ms.StreamRenderer(b);
    each.words = () => false;
    for (let pos = 0, bad = false; pos < text.length && !bad;) {
      const src = text.slice(0, pos = Math.min(text.length, pos + 6));
      fast.update(src, false);
      // (No room for this one more: then they are measured.)
      if (each.tail?.cols) each.tail.cols = [...each.tail.cols, 1e6];
      each.update(src, false);
      const [x, y] = [a, b].map((box) => [box.offsetHeight, ...[...box.querySelectorAll('th')].map((e) => Math.round(e.getBoundingClientRect().width))]);
      if ((bad = x.some((v, k) => Math.abs(v - y[k]) > 1))) out.differ.push({ i, src: src.slice(-60), fast: x.join(), each: y.join() });
    }
    a.remove(); b.remove();
  }
  return out;
})()`);

/** Pieces with a pause before each. What is there after every one of them is what the whole of it makes at once. */
const pieceByPiece = (p, cases) => p.eval(`(async () => {
  const ms = await __mod('lib/mdstream.ts'), now = performance.now.bind(performance), wrong = {};
  const make = () => { const b = document.createElement('div'); b.className = 'md md-answer'; b.style.cssText = 'width: 640px'; document.body.append(b); return b; };
  const wide = (box) => { const r = document.createRange(); r.selectNodeContents(box); return r.getBoundingClientRect().width; };
  let later = 0;
  performance.now = () => now() + later;
  for (const [name, pieces] of Object.entries(${JSON.stringify(cases)})) {
    const a = make(), b = make(), fast = new ms.StreamRenderer(a);
    let src = '';
    for (const piece of pieces) {
      later += 400;
      fast.update(src += piece, false);
      new ms.StreamRenderer(b).update(src, true);
      if (a.textContent.trimEnd() !== b.textContent.trimEnd()) wrong[name] ??= [a.textContent.slice(-40), b.textContent.slice(-40)];
      if (a.children.length === 1 && a.firstChild.nodeName === 'P' && Math.abs(wide(a.firstChild) - wide(b.firstChild)) > 0.6) wrong[name] ??= [wide(a.firstChild), wide(b.firstChild)];
      b.replaceChildren();
    }
    a.remove(); b.remove();
  }
  delete performance.now;
  return wrong;
})()`);

/** What changes in the answer being written from now on. */
const WATCH = `(() => {
  const w = window.__came = { nodes: 0, texts: 0 }, box = document.querySelector('${T} .md.streaming');
  new MutationObserver((l) => { for (const m of l) m.type === 'characterData' ? w.texts++ : (w.nodes += m.addedNodes.length + m.removedNodes.length); }).observe(box, { childList: true, characterData: true, subtree: true });
  return true;
})()`;

run(async () => {
  await mock("/__mock/reset");
  const ws = await wsClient("What an answer costs");
  const p = await device();
  await p.viewport(1440, 900, false, 1);
  await signIn(p, "What an answer costs");
  const same = await sameAsAnew(p);
  check(!same.bad, `after each of ${same.pieces} pieces (${same.fast} of them plain words) the page is the same as rendered anew`, same.bad);
  if (KIND || ROUNDS !== 8) return finish();
  check(same.fast > same.pieces * 0.2, "…and plain words do go on in place", same);
  const tables = await sameAsMeasured(p);
  check(!tables.differ.length, `the columns of ${tables.tables} tables in a phone's width are what they are when measured after every piece`, tables.differ.slice(0, 3));
  const wrong = await pieceByPiece(p, {
    flag: ["Now one of the words is this: 🇩", "🇪", " and", " so on"],
    hindi: ["Now one of the words is this: विद्", "यार्थी", " and", " so on"],
    arabic: ["السل", "ام عل", "يكم ورح", "مة ال", "له"],
    family: ["go 👩", "\u200d👩", "\u200d👧", " on"],
    accent: ["cafe", "\u0301 and re", "\u0301sume", "\u0301"],
    japanese: ["日本", "語の文", "章です", "。中", "文も"],
    "a cell without a column, in a quote": ["> | Part | State |\n> |---|---|\n> | door | ok | ok", " and", " done"],
    "a cell without a column, in a list": ["- Parts\n\n  | Part | State |\n  |---|---|\n  | door | ok | ok", " and", " done"],
    "a link's address in a quote": ["> see docs/a\n>\n> [a]: docs/a", " x", " y"],
    "a link's address in a list": ["- see docs/a\n\n  [a]: docs/a", "bc", " y"],
  });
  check(!Object.keys(wrong).length, "letters that belong together stay together over a pause, and words that don't show don't", wrong);

  const { id } = (await ws.rpc("create_session", { title: "Costs" })).result;
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  await p.send("Performance.enable");
  const say = (text) => ws.rpc("mock_stream_delta", { session_id: id, text });
  const shows = (text) => p.waitFor(`document.querySelector('${T} .md.streaming')?.textContent.trimEnd().endsWith(${JSON.stringify(text)})`);
  const fading = () => p.eval(`document.querySelector('${T} .md.streaming').getAnimations({ subtree: true }).length`);
  /** Pieces of six letters, twenty a second (every `gap` ms). */
  const pieces = async (text, after = () => {}, gap = 50) => {
    const n = Math.ceil(text.length / 6), before = await layouts(p), came = await p.eval(`({ ...window.__came })`);
    for (let i = 0; i < n; i++) { await say(text.slice(i * 6, i * 6 + 6)); await sleep(gap); await after(); }
    await shows(text.trimEnd().slice(-20));
    const now = await p.eval(`({ ...window.__came })`), each = (x) => +(x / n).toFixed(2);
    return { n, layouts: each(await layouts(p) - before), nodes: each(now.nodes - came.nodes), texts: each(now.texts - came.texts) };
  };
  await say("The parts list has all the repairs in order, and the larger drawings are kept in a separate chapter.\n\nNow the next part of it begins. ");
  await shows("begins.");
  await sleep(1500);
  await say("One more ");
  await shows("One more");
  check(await fading() === 1, "words that come after a pause fade in");
  const fades = [];
  await pieces("and then the work goes on with the next line of the list, ", async () => fades.push(await fading()));
  check(fades.slice(4).every((n) => !n), "words that follow each other don't: nobody would see it", fades);
  await p.eval(WATCH);
  const words = await pieces("then with the one behind that, word by word as a model writes them, up to here and a little further. And so on, until all of it is done and written down. ");
  check(words.nodes <= 0.3 && words.texts <= 1.3, `a few letters more change the text they go on in, and no other node (${words.texts} texts, ${words.nodes} nodes a piece)`, words);
  check(words.layouts <= 1.6, `…and the page is laid out once for them (${words.layouts} times a piece)`, words);
  const slow = await pieces("A slow model writes a few letters, then waits a moment and goes on. ", undefined, 300);
  check(slow.nodes <= 0.6 && slow.texts <= 3, `nor when every one of them fades in (${slow.texts} texts, ${slow.nodes} nodes a piece)`, slow);

  await say("\n\n| Part | Where | Count |\n|---|---|---|\n| Bracket | on the shelf at the back wall | 12 |\n| Hinge | ");
  await shows("Hinge");
  await sleep(800);
  const table = await pieces("in the box ");
  check(table.layouts <= 2.2, `words in a table's cell that has room don't measure its columns again (${table.layouts} layouts a piece)`, table);

  await say(" | 3 |\n\nDone.");
  await ws.rpc("mock_stream_delta", { session_id: id, finish: true });
  await p.waitFor(`!document.querySelector('${T} .md.streaming')`);
  await sleep(1500);
  await p.click(".pane.focused textarea");
  const line = "a letter typed here";
  await p.send("Input.insertText", { text: "So" });
  await sleep(400);
  const before = await layouts(p);
  for (const text of line) { await p.send("Input.insertText", { text }); await sleep(50); }
  const typed = +((await layouts(p) - before) / line.length).toFixed(2);
  check(typed <= 1.7, `a letter typed into the message box lays the page out once (${typed} times)`);
  const grows = async (text) => { await p.send("Input.insertText", { text }); await sleep(250); return p.eval(`(() => { const e = document.querySelector('.pane.focused textarea'); return { high: e.clientHeight, needs: e.scrollHeight, says: e.value.length }; })()`); };
  const some = " and more of it".repeat(20), one = await grows("."), more = await grows(some);
  for (let i = 0; i < 9; i++) await grows(some);
  const most = await grows(some);
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2, commands: ["selectAll"] });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
  const less = await grows("Short");
  check(more.high > one.high && more.needs <= more.high && most.high > more.high && most.needs > most.high && less.high <= one.high && less.says === 5,
    "the box still grows with what is written, up to its most, and gets small again", { one, more, most, less });
  // On a phone, where the box is as wide as before: a smaller text needs less room for the same words. (Also when that isn't its first change.)
  await p.viewport(412, 900, true, 1);
  await sleep(800);
  const size = (n) => p.eval(`__mod('lib/prefs.ts').then((m) => { m.setPrefs('fontSize', ${n}); return true; })`);
  for (const round of [1, 2]) {
    await size(20);
    const large = await grows(round > 1 ? "." : some);
    await size(14);
    const small = await grows(" and on");
    check(small.high < large.high * 0.8 && small.needs <= small.high, `…and small enough when the text gets smaller (${round})`, { large, small });
  }
  check(!p.errors.length, "no page errors", p.errors);
  ws.close();
  finish();
});
