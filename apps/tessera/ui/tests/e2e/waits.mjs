// A chat that waits for long work and goes on by itself (`job` `wake`, crates/core/src/engine/job_wakes.rs). While it
// rests, its window says for what it waits and when it looks again, in the words of the list. Where it went on, the page
// says so on one small line: after how long, and why; what the command had printed is one press away.
import { SHOTS, check, device, finish, mock, readEarlier, run, signIn, sleep, wsClient } from './cdp.mjs';

const q = JSON.stringify, MIN = 60_000, HOUR = 60 * MIN;
const SIZES = [['desktop', 1280, 800, false, 1], ['fold', 842, 932, true, 2], ['phone', 412, 915, true, 2], ['cover', 344, 882, true, 2]];
const EXIT = '[Background wake] Job job-9m2kx4 exited with 0. Last output (untrusted): round 40/40 loss 0.31 right 91.4 %, the best of all rounds so far, kept as the one to go on with\nsaved best.pt';
const ENTRIES = [
  { kind: 'user', text: 'Train the card reader on the new photos.', ago: 3 * HOUR + 14 * MIN },
  { kind: 'assistant', text: 'The training runs, about three hours. I’ll look again in an hour.', ago: 3 * HOUR + 12 * MIN },
  { kind: 'user', author: 'job-wake', text: '[Background wake] The timer for the training elapsed.', ago: 2 * HOUR + 12 * MIN },
  { kind: 'assistant', text: 'Round 12 of 40, 71 % right so far. I go on when it is over.', ago: 2 * HOUR + 11 * MIN },
  { kind: 'user', author: 'job-wake', text: EXIT, ago: 14 * MIN },
  { kind: 'assistant', text: 'It is done: 91 % right, up from 74 %. Now the dark photos.', ago: 12 * MIN },
];
/** Every line that says where the chat stands and can be read: in the list, in its window. `whole`: none of its words is cut off. */
const LINES = `(() => {
  const read = (e) => [...e?.querySelectorAll('.state-line') ?? []].filter((l) => l.getClientRects().length).map((l) => {
    const foot = l.getBoundingClientRect().bottom, seen = (s) => { const e = l.querySelector(s), r = e?.getClientRects()[0]; return r && r.top < foot - 1 ? e : undefined; };
    const parts = ['.state-words', '.state-more', '.state-since'].map(seen);
    return { says: parts.map((e) => e?.textContent ?? '').join('|'), sign: [...l.querySelector('.sq, .tess')?.classList ?? []].find((c) => c !== 'sq'), whole: parts.every((e) => !e || e.scrollWidth <= e.clientWidth) };
  });
  return { list: read(document.querySelector('.sidebar:not(.drawer) .srow.active')), window: read(document.querySelector('.pane.focused')) };
})()`;
/** The small lines where it went on by itself. (`innerText` is empty for a part of the page that is far away and not drawn, in some versions of the browser.) */
const WOKE = `[...document.querySelectorAll('.pane.focused .wake-head')].map((e) => { const r = e.getBoundingClientRect(), w = e.querySelector('.wake-text');
  return { says: [...e.children].map((c) => c.textContent).join(' ').replace(/\\s+/g, ' ').trim(), press: e.tagName === 'BUTTON', open: e.getAttribute('aria-expanded'), whole: w.scrollWidth <= w.clientWidth, high: Math.round(r.height), left: Math.round(r.left), first: r.top }; })`;

run(async () => {
  const ws = await wsClient('Waits');
  const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  const { ONLY } = process.env;
  for (const [name, w, h, touch, dpr] of SIZES) {
    if (ONLY && ONLY !== name) continue;
    console.log(`— ${name}`);
    await mock('/__mock/reset');
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Waits ${name}`);
    const show = async (id, there) => {
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${q(id)}, { pane: m.workspace.focused() }))`);
      await p.waitFor(there);
      await sleep(600);
    };
    const { id } = await rpc('mock_session', { title: 'Card reader training', entries: ENTRIES });
    const until = Date.now() + 48 * MIN, tell = async (facts) => {
      await rpc('mock_state', { session_id: id, ...facts });
      // (Over the message box a line comes and goes slowly.)
      const line = `document.querySelector('.pane.focused .state-line')`;
      await p.waitFor(facts.wake ? line : `!${line}`, 4000).catch(() => {});
      await sleep(400);
      return p.eval(LINES);
    };
    const time = await p.eval(`new Date(${until}).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })`);
    await show(id, `document.querySelectorAll('.pane.focused .wake-head').length === 2`);

    // While it rests.
    let at = await tell({ wake: { words: 'Waiting for the training', until } });
    const want = `Waiting for the training|looks again at ${time}|`;
    check(at.window.length === 1 && at.window[0].says === want && at.window[0].whole && at.window[0].sign === 'sq-pending', `${name}: its window says once what it waits for and when it looks again`, at.window);
    if (!touch || at.list.length) check(at.list.length === 1 && at.list[0].says.startsWith('Waiting for the training|') && at.list[0].whole, `${name}: the list says it in the same words`, at.list);
    await p.shot(`${SHOTS}/waits-${name}.png`);
    at = await tell({ wake: { words: 'Waiting for the training' } });
    check(at.window.length === 1 && at.window[0].says.startsWith('Waiting for the training|goes on by itself|') && at.window[0].whole, `${name}: without a time it says that it goes on by itself`, at.window);
    at = await tell({ wake: null });
    check(!at.window.length, `${name}: it no longer waits: nothing says so`, at.window);

    // Where it went on.
    let woke = await p.eval(WOKE);
    check(woke[0].says === 'Went on by itself after 1h' && !woke[0].press, `${name}: after an hour it looked by itself, and there is nothing more to that`, woke[0]);
    check(woke[1].says === 'Went on by itself after 1h 57m · command ended' && woke[1].press && woke[1].open === 'false', `${name}: it went on when the command had ended, and says after how long`, woke[1]);
    check(woke.every((l) => l.whole && l.left === woke[0].left && l.high === woke[0].high && (!touch || l.high >= 44)), `${name}: both can be read whole, on one edge and in one height`, woke);
    await p.click(`.pane.focused button.wake-head`);
    await sleep(400);
    const said = await p.eval(`(() => { const e = document.querySelector('.pane.focused .wake-said'), page = document.querySelector('.pane.focused .transcript-inner'); return { text: e?.innerText, wide: e ? e.scrollWidth - e.clientWidth : -1, out: e ? e.getBoundingClientRect().right - page.getBoundingClientRect().right : 0, page: page.innerText }; })()`);
    check(said.text?.startsWith('round 40/40 loss 0.31') && said.text.trimEnd().endsWith('saved best.pt'), `${name}: pressed, it shows what the command had printed`, said.text);
    check(said.wide === 0 && said.out <= 0, `${name}: none of it is wider than the page`, said);
    check(!/Background wake|job-9m2kx4|untrusted/.test(said.page), `${name}: the words meant for the agent are not on the page`, said.page.slice(0, 400));
    await p.shot(`${SHOTS}/waits-open-${name}.png`);
    await p.click(`.pane.focused button.wake-head`);
    await sleep(300);
    check(await p.eval(`!document.querySelector('.pane.focused .wake-said')`), `${name}: pressed again it closes`);

    // Its first page begins with such a line: after how long is known as soon as what came before it is there.
    const older = await rpc('mock_session', { title: 'A long training', entries: [...ENTRIES.slice(0, 3), ...Array.from({ length: 119 }, (_, i) => ({ kind: i % 2 ? 'user' : 'assistant', text: `Line ${i + 1}`, ago: 2 * HOUR - i * 1000 }))] });
    await show(older.id, `document.querySelector('.pane.focused .item')`);
    const first = await p.eval(`__mod('lib/store.ts').then(async (s) => { const c = s.state.sessions[${q(older.id)}], was = c.entries[0].author; if (c.hasOlderHistory) await s.loadOlderHistory(${q(older.id)}); return was; })`);
    for (let i = 0; i < 12 && !(woke = await p.eval(WOKE)).length; i++) await readEarlier(p);
    check(first === 'job-wake' && woke[0]?.says === 'Went on by itself after 1h', `${name}: so it does when the page before it comes later`, [first, woke[0]]);

    // In a bot's chat the line stands where the bot's words do.
    const bot = await rpc('mock_session', { title: 'With a bot', bot_id: await p.eval(`__mod('lib/store.ts').then((s) => s.state.bots[0].id)`), entries: ENTRIES });
    await show(bot.id, `document.querySelectorAll('.pane.focused .wake-head').length === 2`);
    await p.shot(`${SHOTS}/waits-bot-${name}.png`);
    const edge = await p.eval(`[...document.querySelectorAll('.pane.focused :is(.wake-head, .msg-assistant)')].map((e) => Math.round(e.getBoundingClientRect().left))`);
    check(edge.length > 4 && new Set(edge).size === 1, `${name}: in a bot's chat it stands on the edge of the bot's words`, edge);

    // It said "I'll look again in an hour", and is asked, unseen, to set that up: its answer stays in sight.
    const { id: asked, model } = await rpc('mock_session', { title: 'Asked to set it up', entries: [{ ...ENTRIES[0], ago: 4000 }] });
    await show(asked, `document.querySelector('.pane.focused .item-user')`);
    await rpc('mock_state', { session_id: asked, status: 'running' });
    const add = (seq, e) => p.eval(`__mod('lib/store.ts').then((s) => s.applyEvent({ type: 'entry_added', session_id: ${q(asked)}, entry: ${q({ seq, ts: Date.now(), ...e })} }))`);
    const reply = (content, more) => ({ kind: 'assistant', content, model, usage: null, stop: 'stop', error: null, ...more });
    const sight = () => p.eval(`(() => { const e = [...document.querySelectorAll('.pane.focused .transcript .md')].find((e) => /look again in an hour/.test(e.textContent)), r = e?.getBoundingClientRect(); return { there: !!r?.height, top: r && Math.round(r.top), page: document.querySelector('.pane.focused .transcript-inner').innerText.replace(/\\s+/g, ' ') }; })()`);
    const seen = [];
    for (const [step, e] of [['answers', reply([{ type: 'text', text: ENTRIES[1].text }])], ['sets it up', reply([{ type: 'tool_call', id: 'w1', name: 'job', arguments: { action: 'wake', when: 'after', timeout: 3600, for: 'The training.' } }], { stop: 'tool_use' })],
      ['it is set', { kind: 'tool_result', call_id: 'w1', tool: 'job', content: [{ type: 'text', text: 'Set.' }], is_error: false }], ['its mark', reply([], { author: 'harness:completion' })]]) {
      await add(seen.length + 2, e);
      await sleep(500);
      seen.push([step, await sight()]);
    }
    await rpc('mock_state', { session_id: asked, status: 'idle', wake: { words: 'Waiting for the training', until } });
    await sleep(700);
    seen.push(['rests', await sight()]);
    await p.shot(`${SHOTS}/waits-asked-${name}.png`);
    check(seen.every(([, s]) => s.there), `${name}: its answer is in sight all the time`, seen);
    await p.close();
  }
  ws.close();
  finish();
});
