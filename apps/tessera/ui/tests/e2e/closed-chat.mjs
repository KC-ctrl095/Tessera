// A chat that was read, whose tile then shows another one. The line breaks, the agent writes on in the first chat, the line is
// back, the reader opens the first chat again by its row. The new messages have to be there, and no hole once the agent goes on.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const q = JSON.stringify;
const line = (model, start) => (seq, text) => ({ seq, ts: start + seq * 1000, kind: seq % 2 ? 'user' : 'assistant', content: [{ type: 'text', text }], ...(seq % 2 ? {} : { model }) });

run(async () => {
  for (const [label, w, h, mobile] of [['desktop', 1440, 900, false], ['phone', 412, 915, true]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const peer = await wsClient(`Writer ${label}`);
    const first = (await peer.rpc('mock_session', { title: 'The garden', entries: [] })).result;
    const other = (await peer.rpc('mock_session', { title: 'The kitchen', entries: [] })).result;
    const start = Date.now() - 600_000, say = line(first.model, start);
    /** The chat with so many messages, for the server and whoever is connected. */
    const put = (info, texts) => mock('/__mock/chats', [{ info: { ...info, status: 'idle', last_seq: texts.length, revision: (info.revision ?? 0) + texts.length, updated_at: start + texts.length * 1000 }, entries: texts.map((t, i) => say(i + 1, t)) }]);
    const words = ['Question one', 'Answer one', 'Question two', 'Answer two', 'Question three', 'Answer three'];
    await put(first, words.slice(0, 2));
    await put(other, ['Which pan?', 'The black one']);

    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
    await signIn(p, `Reader ${label}`);
    const open = (id) => p.eval(`__mod('lib/workspace.ts').then((m) => { m.openSession(${q(id)}, { pane: m.workspace.focused() }); })`);
    const shown = () => p.eval(`(document.querySelector('.pane.focused .transcript') ?? document.querySelector('.pane .transcript'))?.innerText ?? ''`);
    const has = async (list) => { const text = await shown(); return list.filter((t) => text.includes(t)); };
    await open(first.id);
    await p.waitFor(`document.querySelector('.pane .transcript')?.innerText.includes('Answer one')`, 8000);
    await open(other.id);
    await p.waitFor(`document.querySelector('.pane .transcript')?.innerText.includes('The black one')`, 8000);

    // The line breaks, and nobody gets in for four seconds. Meanwhile the agent answers in the first chat.
    peer.close();
    await mock('/__mock/drop?hard=1&for=4000');
    await sleep(300);
    await put(first, words.slice(0, 4));
    await p.waitFor(`__mod('lib/store.ts').then((s) => s.state.conn.state === 'connected' && s.state.ready && s.state.sessions[${q(first.id)}]?.info.last_seq === 4)`, 20000);
    await sleep(1500);

    // The reader opens it again. (The window had the focus all the time: nothing else asks for it.)
    await open(first.id);
    await p.waitFor(`document.querySelector('.pane .transcript')?.innerText.includes('Answer one')`, 8000);
    await sleep(2500);
    let there = await has(words.slice(0, 4));
    check(there.length === 4, `${label}: opened again, the chat shows what was said while the line was gone`, there);

    // The agent goes on: two more messages.
    await put(first, words);
    await mock('/__mock/events', [say(5, words[4]), say(6, words[5])].map((entry) => ({ type: 'entry_added', session_id: first.id, entry })));
    await sleep(3000);
    there = await has(words);
    check(there.length === 6, `${label}: and it has no hole once the agent goes on`, there);
    check(!p.errors.length, `${label}: no page errors`, p.errors);
    await p.close();
  }
  finish();
});
