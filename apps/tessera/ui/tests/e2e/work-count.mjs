// Work, counted and never timed, so a slow computer changes none of it: how much of a chat of 6,241 entries is read
// when one more arrives, and how many elements are styled anew by a page that turns, a grip that is held, a turn at
// work with nothing arriving and a piece of an answer. Each of these once took in the whole chat or both tiles.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const T = '.pane.focused .transcript';
let events = [], traced = () => {};
/** The styling while `act` runs, as the browser itself counts it: the passes, the elements in all of them and in the largest. */
async function styling(p, act) {
  events = [];
  const all = new Promise((r) => (traced = r));
  await p.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline', 'blink.user_timing'] } });
  await act();
  await p.send('Tracing.end');
  await all;
  events.sort((a, b) => a.ts - b.ts);
  const passes = events.filter((e) => e.name === 'UpdateLayoutTree' && e.args?.elementCount).map((e) => e.args.elementCount);
  return { passes: passes.length, all: passes.reduce((a, b) => a + b, 0), most: Math.max(0, ...passes), layouts: events.filter((e) => e.name === 'Layout').length };
}
const touch = (p, type, x, y) => p.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y }] });
async function stroke(p, from, to, y, steps = 14) {
  await touch(p, 'touchStart', from, y);
  for (let i = 1; i <= steps; i++) { await touch(p, 'touchMove', from + ((to - from) * i) / steps, y); await sleep(16); }
  await touch(p, 'touchEnd');
}
/** What the app fetches once it has settled is here: a part or its styles arriving in between would be counted too. */
const settled = (p) => p.eval(`new Promise((done) => {
  let n = -1, still = 0;
  const look = () => { const now = performance.getEntriesByType('resource').length; still = now === n ? still + 1 : 0; n = now; still < 8 ? setTimeout(look, 250) : done(); };
  look();
})`);
const middle = (p, sel) => p.eval(`(r => [r.left + r.width / 2, r.top + r.height / 2])(document.querySelector('${sel}').getBoundingClientRect())`);

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('Work counts');
  const a = (await ws.rpc('mock_phone_lag', { calls: 3000, chats: 1, helpers: 0, answered: true })).result.parents[0].id;
  const rich = (await ws.rpc('create_session', { title: 'A long answer' })).result.id;
  await ws.rpc('mock_stream', { session_id: rich, size: 30000, chunk: [3000, 4000], delay: [1, 2], seed: 5 });
  const p = await device();
  p.on('Tracing.dataCollected', (e) => { for (const x of e.value) events.push(x); });
  p.on('Tracing.tracingComplete', () => traced());
  await p.viewport(412, 915, true, 1);
  await signIn(p, 'Work counts');
  await p.eval(`(async () => {
    window.W = { ws: await __mod('lib/workspace.ts'), s: await __mod('lib/store.ts'), h: await __mod('lib/history.ts') };
    W.raw = (await import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('solid-js_store')))).unwrap;
    W.frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
    W.ws.openSession('${rich}', { pane: W.ws.workspace.focused() });
  })()`);
  await p.waitFor(`document.querySelectorAll('${T} .msg-assistant *').length > 1500`, 60000);
  await p.eval(`W.ws.openSession('${a}', { beside: true })`);
  await p.waitFor(`W.s.state.sessions['${a}']?.loaded && document.querySelector('${T} .msg-assistant')`, 60000);
  await p.eval(`W.h.historyTo('${a}', 0)`);
  await p.eval('performance.setResourceTimingBufferSize(5000)');
  await settled(p);

  console.log('— a page turns, a grip is held —');
  // There and back once before it counts: a page seen for the first time is drawn for the first time.
  await stroke(p, 60, 350, 420); await sleep(900);
  await stroke(p, 350, 60, 420); await sleep(900);
  check(await p.eval(`W.ws.workspace.order().indexOf(W.ws.workspace.focused())`) === 1, 'two swipes went there and back');
  await settled(p);
  const turned = await styling(p, async () => { await stroke(p, 60, 350, 420); await sleep(900); });
  check(await p.eval(`W.ws.workspace.order().indexOf(W.ws.workspace.focused())`) === 0, 'the swipe turned the page');
  check(turned.all <= 300, 'and styled no more than what moves, not the chats on both pages', turned);
  await p.viewport(693, 769, true, 1);
  await p.waitFor(`document.querySelector('.dual-handle')`);
  await sleep(900);
  const at = await middle(p, '.dual-handle');
  const held = await styling(p, async () => { await stroke(p, at[0], at[0] - 60, at[1], 4); await sleep(400); });
  check((await middle(p, '.dual-handle'))[0] < at[0] - 40, 'the grip between two tiles moved', at);
  check(held.most <= 150, 'taking it and letting go styled only what shows it', held);
  await p.viewport(1440, 900, false, 1);
  await p.waitFor(`document.querySelector('.divider')`);
  await sleep(900);
  const [x, y] = await middle(p, '.divider');
  let over;
  const pulled = await styling(p, async () => {
    await p.down(x, y);
    for (let i = 1; i <= 6; i++) { await p.move(x + i * 20, y - i * 6); await sleep(30); }
    over = await p.eval(`(() => { const e = document.elementFromPoint(${x + 340}, ${y}); return { cursor: getComputedStyle(e, e.matches('.workspace') ? '::after' : null).cursor, picked: String(getSelection()).length }; })()`);
    await p.up(x + 120, y - 36);
    await sleep(400);
  });
  check((await middle(p, '.divider'))[0] > x + 80, 'a divider moved with the mouse', x);
  check(pulled.most <= 150, 'and styled only what shows it', pulled);
  check(over.cursor === 'col-resize' && !over.picked, 'its cursor showed over the tiles meanwhile, and no text was picked', over);

  console.log('— a turn at work, an answer that streams, entries that arrive —');
  await p.viewport(412, 915, true, 1);
  await p.eval(`(async () => {
    W.ws.focusPane(W.ws.workspace.order().find((id) => W.ws.workspace.panes[id].content.sessionId === '${a}'));
    const s = W.s.state.sessions['${a}'];
    W.seq = s.info.last_seq; W.model = s.info.model;
    W.s.setState('sessions', '${a}', 'info', 'status', 'running');
    W.s.applyEvent({ type: 'entry_added', session_id: '${a}', entry: { kind: 'user', seq: ++W.seq, ts: Date.now(), content: [{ type: 'text', text: 'And now the summary.' }] } });
    W.s.applyEvent({ type: 'stream_started', session_id: '${a}', model: W.model });
  })()`);
  await p.waitFor(`document.querySelector('${T} .turn-fold.live .tess, ${T} .live-line .tess, ${T} .tess')`);
  await sleep(1200);
  const idle = await styling(p, () => sleep(4000));
  check(idle.passes <= 40 && idle.all <= 400, 'with nothing arriving a turn at work styles its sign a few times a second, not in every frame', idle);
  check(idle.layouts <= 12, 'and lays nothing out for it', idle);
  await p.eval(`(async () => {
    W.piece = async (text, index = 1, part = 'text') => { performance.mark('piece'); W.s.applyEvent({ type: 'stream_delta', session_id: '${a}', delta: { index, part, text } }); W.s.flushDeltas(); await W.frame(); };
    for (let i = 0; i < 8; i++) await W.piece('Some reasoning. ', 0, 'thinking');
  })()`);
  await sleep(600);
  await p.send('Performance.enable');
  const passes = async () => (await p.send('Performance.getMetrics')).metrics.find((m) => m.name === 'RecalcStyleCount').value;
  const before = await passes();
  await p.eval(`(async () => { for (let i = 0; i < 80; i++) await W.piece('and more of it ', 0, 'thinking'); })()`);
  const thought = await passes() - before;
  check(thought <= 60, 'eighty pieces of reasoning nobody opened style nothing but the sign', thought);
  await p.eval(`(async () => { for (let i = 0; i < 8; i++) await W.piece('These words begin one paragraph of the answer. '); })()`);
  await sleep(600);
  await styling(p, () => p.eval(`(async () => { for (let i = 0; i < 60; i++) await W.piece('and it goes on '); })()`));
  const each = [];
  for (const e of events) {
    if (e.name === 'piece') each.push(0);
    else if (each.length && e.name === 'UpdateLayoutTree') each[each.length - 1] += e.args?.elementCount ?? 0;
  }
  const usual = each.slice().sort((m, n) => m - n)[each.length >> 1];
  check(each.length === 60 && usual <= 8, 'a piece of an answer styles the paragraph it lands in, nothing else', { usual, each: each.join(' ') });
  await p.eval(`W.s.applyEvent({ type: 'entry_added', session_id: '${a}', entry: { kind: 'assistant', seq: ++W.seq, ts: Date.now(), model: W.model, stop: 'tool_use', content: [{ type: 'text', text: 'These words begin one paragraph of the answer.' }, { type: 'tool_call', id: 'count-first', name: 'read', arguments: { path: '/synthetic/first' } }] } })`);
  await sleep(600);
  const read = await p.eval(`(async () => {
    const all = W.raw(W.s.state.sessions['${a}'].entries), n = all.length, seen = new Set();
    let reads = 0;
    all.forEach((e, i) => {
      for (const k of ['seq', 'kind']) {
        const value = e[k];
        Object.defineProperty(e, k, { configurable: true, enumerable: true, get: () => (reads++, seen.add(i), value), set: (v) => Object.defineProperty(e, k, { value: v, writable: true }) });
      }
    });
    for (let i = 0; i < 10; i++) {
      const id = 'count-' + i;
      W.s.applyEvent({ type: 'entry_added', session_id: '${a}', entry: { kind: 'assistant', seq: ++W.seq, ts: Date.now(), model: W.model, stop: 'tool_use', content: [{ type: 'tool_call', id, name: 'read', arguments: { path: '/synthetic/' + id } }] } });
      W.s.applyEvent({ type: 'entry_added', session_id: '${a}', entry: { kind: 'tool_result', seq: ++W.seq, ts: Date.now(), call_id: id, tool_name: 'read', content: [{ type: 'text', text: 'Synthetic' }] } });
      await W.frame();
    }
    return { entries: n, reads: Math.round(reads / 20), seen: seen.size };
  })()`);
  check(read.entries > 6000, 'the whole chat is there', read);
  check(read.reads <= 600 && read.seen <= 600, 'an entry that arrives reads the end of the chat, never all of it', read);
  check(await p.eval(`document.querySelector('.pane.focused').textContent.includes('count-9') || W.raw(W.s.state.sessions['${a}'].entries).at(-1).call_id === 'count-9'`), 'and all of them arrived');
  check(!p.errors.length, 'no page errors', p.errors.slice(0, 3));
  console.log('\ncounted', JSON.stringify({ turned, held, pulled, idle, thought, piece: usual, read }));
  await p.close();
  ws.close();
  finish();
});
