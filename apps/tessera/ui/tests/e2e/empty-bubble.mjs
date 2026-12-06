// No empty answer bubbles (the owner's report): a reply part with nothing in it yet, or only spaces
// (some providers send one between tool calls), draws no bubble while it streams, and none once
// the entry is committed either. The text that follows still shows.
import { check, device, finish, run, signIn, sleep } from "./cdp.mjs";

run(async () => {
  for (const [name, width, height, mobile] of [["desktop", 1440, 900, false], ["phone", 412, 915, true]]) {
    const p = await device();
    await p.viewport(width, height, mobile);
    await signIn(p, "Empty bubbles " + name);
    const id = await p.eval(`__mod('lib/store.ts').then(m => Object.keys(m.state.sessions)[0])`);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelector('.pane.focused .transcript')`, 6000);
    const bubbles = () =>
      p.eval(`[...document.querySelectorAll('.pane.focused .msg-assistant')].map(e => e.textContent.trim())`);
    const before = (await bubbles()).length;
    await p.eval(`__mod('lib/store.ts').then(m => {
      const after = m.state.sessions['${id}'].info.last_seq;
      m.applyEvent({ type: 'stream_started', session_id: '${id}', model: 'mock/m', after_seq: after });
      m.applyEvent({ type: 'stream_delta', session_id: '${id}', delta: { part: 'text', index: 0, text: '' } });
      m.applyEvent({ type: 'stream_delta', session_id: '${id}', delta: { part: 'text', index: 0, text: '  \\n' } });
    })`);
    await sleep(200);
    let now = await bubbles();
    check(now.length === before && !now.includes(""), `${name}: an empty streamed part draws no bubble`, now);
    await p.eval(`__mod('lib/store.ts').then(m => m.applyEvent({ type: 'stream_delta', session_id: '${id}', delta: { part: 'text', index: 1, text: 'Updating the work record:' } }))`);
    await p.waitFor(`[...document.querySelectorAll('.pane.focused .msg-assistant')].some(e => e.textContent.includes('Updating the work record'))`, 4000);
    now = await bubbles();
    check(!now.includes(""), `${name}: the text after it shows, still without an empty bubble`, now);
    await p.eval(`__mod('lib/store.ts').then(m => {
      const s = m.state.sessions['${id}'];
      const seq = s.info.last_seq + 1;
      m.applyEvent({ type: 'entry_added', session_id: '${id}', entry: { seq, ts: Date.now(), kind: 'assistant', model: s.info.model,
        usage: { input: 1, output: 1, cache_read: 0, cache_write: 0 }, stop: 'end_turn',
        content: [{ type: 'text', text: '  ' }, { type: 'text', text: 'Updating the work record:' }] } });
      m.applyEvent({ type: 'stream_ended', session_id: '${id}' });
    })`);
    await sleep(300);
    now = await bubbles();
    check(!now.includes("") && now.some((t) => t.includes("Updating the work record")), `${name}: committed, still no empty bubble`, now);
    await p.close();
  }
  finish();
});
