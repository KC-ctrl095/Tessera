// Talking to a working agent: what is said now is a message in the chat at once (sent, then read; it can
// be changed, taken back or read now), what is for later is a card above the composer. Scoped Stop and
// delivery across a resync; pictures and files on a queued message while it is edited.
import fs from "node:fs";
import { SCRATCH, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";
import { hitTarget } from './target-input.mjs';

const SID = "ses_2b7e91c04d5a";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const queued = (p) => p.eval(`__mod('lib/store.ts').then(m => JSON.parse(JSON.stringify(m.state.sessions['${SID}']?.queued ?? [])))`);
const cards = (p) => p.eval(`[...document.querySelectorAll('.pane.focused .qcard:not(.leaving)')].map(c => ({ tag: (c.querySelector('.qtag') ?? c.closest('.qcards').previousElementSibling).textContent.trim(), text: c.querySelector('.qtext, .qinput')?.textContent || c.querySelector('.qinput')?.value }))`);
/** The waiting rows: how high they are, how many lines the words take, and how far from the middle anything in them stands. */
const lines = (p) => p.eval(`[...document.querySelectorAll('.pane.focused .qcard')].map(c => { const mid = e => { const r = e.getBoundingClientRect(); return r.y + r.height / 2; }, t = c.querySelector('.qtext');
  return { h: c.offsetHeight, off: Math.max(...[...c.querySelectorAll('.qtag, .qgrip, .qatt, .qtext, .qbtn, .qacts svg')].map(e => Math.abs(mid(e) - mid(c)))), lines: Math.round(t.offsetHeight / parseFloat(getComputedStyle(t).lineHeight)), cut: t.scrollWidth > t.clientWidth }; })`);
/** Where a waiting row has the middle of its first line and its buttons, from its own top and left edge. */
const spots = (p, sel) => p.eval(`(() => { const c = ${sel}, o = c.getBoundingClientRect(), mid = e => { const r = e.getBoundingClientRect(); return r.y + r.height / 2 - o.y; };
  const t = c.querySelector('.qtext, .qinput'), s = getComputedStyle(t), r = t.getBoundingClientRect();
  return { x: r.x - o.x, line: r.y - o.y + parseFloat(s.paddingTop) + parseFloat(s.lineHeight) / 2, buttons: [...c.querySelectorAll('.qbtn')].map(mid) }; })()`);
/** Messages in the chat the agent has not read: `{ text, state }`, oldest first. */
const bubbles = (p) => p.eval(`[...document.querySelectorAll('.pane.focused .msg-user:not([data-seq], .pending)')].map(b => ({ text: b.querySelector('.bubble').innerText.trim(), state: (b.querySelector('.msg-state span') ?? b.querySelector('.msg-state'))?.textContent ?? '' }))`);
/** What the newest message of the user's in the chat's history says about being read. */
const readState = (p) => p.eval(`[...document.querySelectorAll('.pane.focused .msg-user[data-seq]')].at(-1)?.querySelector('.msg-state')?.textContent ?? ''`);
const bubbleSel = (re) => `[...document.querySelectorAll('.pane.focused .msg-user:not([data-seq], .pending)')].find(c => ${re}.test(c.textContent))`;
const users = (p) => p.eval(`__mod('lib/store.ts').then(m => (m.state.sessions['${SID}']?.entries ?? []).filter(e => e.kind === 'user' && !e.author).map(e => e.content.filter(c => c.type === 'text').map(c => c.text).join('\\n')))`);
const status = (p) => p.eval(`__mod('lib/store.ts').then(m => m.state.sessions['${SID}']?.info.status)`);
/** The card (in the focused tile) whose text matches `re`. */
const cardSel = (re) => `[...document.querySelectorAll('.pane.focused .qcard:not(.leaving)')].find(c => ${re}.test(c.textContent))`;
const clickIn = (p, re, label) => hitTarget(p, `${cardSel(re)}.querySelector('[aria-label="${label}"]')`, !!p.touchInput, `queue ${label}`);
const pressSave = (p) => hitTarget(p, `document.querySelector('.pane.focused .qcard.editing .qbtn.primary')`, !!p.touchInput, 'queue Save');

async function typeSend(p, text, mobile, queue = false) {
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  await p.type(text);
  if (queue) await hitTarget(p, `document.querySelector('.pane.focused [aria-label="Queue after this turn"]')`, mobile, 'queue after this turn');
  else if (mobile) await p.click(".pane.focused .send-btn:not(.stop)");
  else await p.key("Enter", "Enter", 0, 13);
  await sleep(250);
}

async function openChat(p, label, w, h, mobile, theme) {
  const ok = await p.viewport(w, h, mobile, mobile ? 2 : 1);
  p.touchInput = mobile;
  await signIn(p, `Queue ${label}`);
  await p.theme(theme);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${SID}', { pane: m.workspace.focused() }))`);
  await sleep(1200);
  return ok;
}

/** The actions of a message in the chat: they show on hover, on touch a long press opens them as a menu. */
async function bubbleAct(p, re, label) {
  const at = await p.eval(`(() => { const e = ${bubbleSel(re)}; e.scrollIntoView({ block: 'nearest' }); const r = e.querySelector('.bubble').getBoundingClientRect(); return { x: r.right - 12, y: r.top + r.height / 2 }; })()`);
  if (p.touchInput) {
    await p.send('Page.bringToFront');
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await sleep(650);
    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const item = `[...document.querySelectorAll('.menu-item')].find(b => b.innerText.trim() === '${label}')`;
    await p.waitFor(item);
    await sleep(350);
    await hitTarget(p, item, true, `message ${label}`);
  } else {
    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    await sleep(250);
    const b = await p.eval(`(() => { const e = ${bubbleSel(re)}.querySelector('[aria-label="${label}"]'), r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, seen: Number(getComputedStyle(e.parentElement).opacity), hit: e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }; })()`);
    check(b.seen > 0.9 && b.hit, `message ${label}: shows when the pointer is on the message`, b);
    await p.mouse(b.x, b.y);
  }
}

/** Until `fn()` is truthy (or the time is up); returns its last value. */
async function until(fn, ms = 15000) {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) {
    v = await fn();
    if (v) return v;
    await sleep(100);
  }
  return v;
}

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const c = await wsClient("queue-probe");
  const rpc = (method, params = {}) => c.rpc(method, { session_id: SID, ...params });
  const send = (text, delivery) => rpc('send', { content: [{ type: 'text', text }], delivery });
  const snap = async () => (await rpc('get_session')).result;
  const hold = () => rpc('mock_composer', { hold_step: SID });
  const release = () => rpc('mock_composer', { release_step: SID });
  for (const legacy of process.env.MOCK_LEGACY_QUEUE ? [true] : [false, true]) {
    await mock(`/__mock/reset${legacy ? '?legacy_queue=1' : ''}`);
    const label = legacy ? 'production mock' : 'current mock';
    for (const mode of ['interrupt', 'interrupt_queued']) {
      await mock(`/__mock/reset${legacy ? '?legacy_queue=1' : ''}`);
      await hold();
      await send('old auto');
      await send('another follow-up', 'auto');
      let s = await snap();
      check(s.queued.length === 2 && s.queued.every(q => !q.steer && !q.interrupt), `${label}: old auto waits as a follow-up`, s.queued);
      if (mode === 'interrupt_queued') {
        await send('Send this now', 'auto');
        await rpc(mode, { index: 2 });
      } else await send('Send this now', mode);
      s = await snap();
      check(s.queued[0]?.interrupt && s.queued[0].text === 'Send this now', `${label}: ${mode} shows a handoff card`, s.queued);
      const next = await until(async () => {
        const snapshot = await snap();
        return snapshot.entries.filter(e => e.kind === 'user').at(-1)?.content[0].text === 'Send this now' && snapshot;
      }, 3000);
      check(next?.info.status === 'running' && next.queued.map(q => q.text).join(',') === 'old auto,another follow-up', `${label}: ${mode} starts a new turn and leaves both other cards waiting`, next?.queued);
    }
  }
  await mock('/__mock/reset');
  check((await rpc('dequeue', { index: 9 })).error?.code === 'not_found', 'out-of-range index is not_found');

  // What is written waits for the end of the sentence, unless the user wants it read now. Nothing stops for it.
  if (!process.env.MOCK_LEGACY_QUEUE) for (const [label, w, h, mobile] of [['desktop', 1440, 900, false], ['phone', 412, 915, true]]) {
    await mock('/__mock/reset');
    const p = await device();
    await openChat(p, `read now ${label}`, w, h, mobile, 'dark');
    await rpc('mock_composer', { hold_step: SID, writing: 'The build is fine so far and I am going through the tests.' });
    await p.waitFor(`document.querySelector('.pane.focused .transcript').innerText.includes('through the tests.')`);
    await send('Keep this for later', 'follow_up');
    // Every bubble the message ever has: it must never stand there twice, nor vanish in between.
    await p.eval(`(() => {
      const count = () => [...document.querySelectorAll('.pane.focused .msg-user')].filter(b => b.innerText.includes('Change course')).length;
      window.__seen = []; const look = () => { const n = count(); if (n !== window.__seen.at(-1)) window.__seen.push(n); };
      new MutationObserver(look).observe(document.querySelector('.pane.focused .transcript'), { childList: true, subtree: true, characterData: true });
    })()`);
    await typeSend(p, 'Change course', mobile);
    check(await until(async () => (await bubbles(p))[0]?.state === 'Sent', 2000), `${label}: what is said to the working agent is a message in the chat, marked as sent`, await bubbles(p));
    // (The cards' own part of the app is loaded with the first of them.)
    check(await until(async () => (await cards(p)).map((c) => c.text).join() === 'Keep this for later', 3000), `${label}: only what is for later is a card`, await cards(p));
    const order = await p.eval(`(() => { const b = ${bubbleSel(/Change course/)}, rows = [...document.querySelectorAll('.pane.focused .transcript-inner > *')]; const live = rows.findLast(r => r.innerText.includes('through the tests.')); return !!(live.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) && b.getBoundingClientRect().top >= live.getBoundingClientRect().bottom - 1; })()`);
    check(order, `${label}: it stands under the answer being written`);
    check(await p.eval(`document.querySelector('.pane.focused .composer textarea').value === ''`), `${label}: the composer is empty and ready for the next one`);
    check(!await p.eval(`(b => b && getComputedStyle(b).visibility !== 'hidden')(document.querySelector('.pane.focused .msg-now'))`), `${label}: a short sentence is over before anything is offered`);
    await sleep(1700);
    const now = await p.eval(`(() => { const b = document.querySelector('.pane.focused .msg-now'), r = b?.getBoundingClientRect(); return b && { text: b.innerText, seen: getComputedStyle(b).visibility, hits: [[0, -10], [0, 10], [-6, 0], [6, 0]].every(([x, y]) => b.contains(document.elementFromPoint(x < 0 ? r.left + x : x > 0 ? r.right + x : r.x + r.width / 2, y < 0 ? r.top + y : y > 0 ? r.bottom + y : r.y + r.height / 2))) }; })()`);
    check(now?.text === 'Read now' && now.seen === 'visible' && now.hits, `${label}: while the agent goes on writing, the message can be read now, with room for a finger`, now);
    await p.shot(`${SHOTS}/message-waiting-${label}.png`);
    const hidden = await p.eval(`__mod('lib/store.ts').then(m => {
      const set = (key, value) => m.setState('sessions', '${SID}', 'info', key, value), has = () => !!document.querySelector('.pane.focused .msg-now');
      const kind = m.state.sessions['${SID}'].info.kind, out = {};
      set('kind', 'subagent'); out.helper = has(); set('kind', kind);
      set('working_for', { session_id: 'parent', call_id: 'call', since: Date.now(), from_seq: 0 }); out.handoff = has(); set('working_for', undefined);
      m.setState('server', 'reads_now', false); out.older = has(); m.setState('server', 'reads_now', true);
      out.back = has(); return out;
    })`);
    check(!hidden.helper && !hidden.handoff && !hidden.older && hidden.back, `${label}: not in a helper, a handoff, or where a server would stop the turn for it`, hidden);
    // Over an approval that came after it, where nothing is being written: only the chat's own closes for it.
    const over = await p.eval(`__mod('lib/store.ts').then(m => {
      const set = (...at) => m.setState('sessions', '${SID}', ...at), has = () => !!document.querySelector('.pane.focused .msg-now');
      const asks = (more) => { set('approvals', [{ id: 'test-ask', tool: 'write', summary: 'Save a file', reason: 'Needs approval', arguments: {}, call_id: 'call_chk1', ...more }]); const now = has(); set('approvals', []); return now; };
      const out = { writing: asks({ helper: 'Cleaner' }) };
      set('streaming', 'ended', true);
      Object.assign(out, { quiet: has(), own: asks({}), helper: asks({ helper: 'Cleaner' }), claudes: asks({ call_id: 'toolu_of_its_helper' }) });
      set('streaming', 'ended', false); return out;
    })`);
    check(over.own && !over.quiet && !over.helper && !over.claudes && over.writing, `${label}: over an approval of the chat's own, not over a helper's, which stays open whatever is said here`, over);
    // Transport refusal must not lose the message or stop the agent.
    await p.eval(`__mod('lib/store.ts').then(({ api }) => {
      const interrupt = api.interruptQueued;
      api.interruptQueued = async () => { api.interruptQueued = interrupt; throw new Error('Mock queue write failed'); };
    })`);
    const offered = `(b => b && getComputedStyle(b).visibility === 'visible')(document.querySelector('.pane.focused .msg-now'))`;
    await p.waitFor(offered);
    await p.click('.pane.focused .msg-now');
    await p.waitFor(`document.body.innerText.includes('Mock queue write failed')`);
    check((await bubbles(p)).length === 1 && await p.eval(`!!document.querySelector('.pane.focused .msg-now')`), `${label}: a refused "Read now" leaves the message and the offer`);
    const before = await snap();
    await p.waitFor(offered);
    await p.click('.pane.focused .msg-now');
    const next = await until(async () => {
      const s = await snap();
      return s.entries.filter(e => e.kind === 'user').at(-1)?.content[0].text === 'Change course' && s;
    }, 3000);
    const later = next?.entries.slice(before.entries.length) ?? [];
    check(later.map((e) => e.kind).join() === 'assistant,user' && later[0].content[0].text.endsWith('through the tests.') && next.info.status === 'running'
      && !next.entries.some((e) => e.kind === 'notice' && e.text === 'Stopped.') && next.queued.map(q => q.text).join() === 'Keep this for later',
      `${label}: read now, the sentence stays, the turn goes on and what is for later still waits`, later);
    check(await until(async () => (await readState(p)) === 'Read' && !(await bubbles(p)).length, 2000), `${label}: then it says it was read`);
    const seen = await p.eval('window.__seen.slice(window.__seen.indexOf(1))');
    check(seen.join() === '1', `${label}: one message from the tap on Send until it is read, never two and never none`, seen);
    await p.shot(`${SHOTS}/message-read-${label}.png`);
    // A thought gives way by itself.
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`, 5000).catch(() => {});
    await p.close();
  }
  // Claude Code may write on while its calls ask, several at once, and is given the message after that: with the approvals open it goes
  // from the queue into the chat. What is offered under it goes along as it is, and does not come back while they close for it one by one.
  if (!process.env.MOCK_LEGACY_QUEUE) for (const [how, want] of [['left alone', 'visible visible visible none'], ['pressed', 'visible none none none'], ['open before it was sent', 'hidden hidden hidden none']]) {
    await mock('/__mock/reset');
    const p = await device();
    await openChat(p, `approvals ${how}`, 412, 915, true, 'dark');
    await rpc('mock_composer', { hold_step: SID, writing: 'The build is fine so far and I am going through the tests.' });
    await p.waitFor(`document.querySelector('.pane.focused .transcript').innerText.includes('through the tests.')`);
    // What the next frames show of it, once painted: `none/visible` if it goes and comes back.
    const tell = (...events) => p.eval(`__mod('lib/store.ts').then(async m => {
      for (const e of ${JSON.stringify(events)}) m.applyEvent({ session_id: '${SID}', ...e });
      const seen = [], painted = new MessageChannel();
      for (let i = 0; i < 4; i++) {
        await new Promise(next => { painted.port1.onmessage = next; requestAnimationFrame(() => painted.port2.postMessage(0)); });
        const b = document.querySelector('.pane.focused .msg-now'), now = b ? getComputedStyle(b).visibility : 'none';
        if (now !== seen.at(-1)) seen.push(now);
      }
      return seen.join('/');
    })`);
    const asks = ['one', 'two'].map((id) => ({ type: 'approval_requested', request: { id, call_id: 'call_chk1', tool: 'write', summary: 'Save a file', reason: 'Needs approval', arguments: {} } }));
    const closed = (request_id) => tell({ type: 'approval_resolved', request_id, decision: 'deny' });
    const before = how === 'open before it was sent';
    if (before) await tell(...asks);
    await typeSend(p, 'Change course', true);
    const seen = [await tell(...before ? [] : asks)];
    if (how === 'pressed') await p.eval(`__mod('lib/store.ts').then(({ api }) => { api.interruptQueued = async () => null; document.querySelector('.pane.focused .msg-now').click(); })`);
    const { row, info } = await p.eval(`__mod('lib/store.ts').then(m => { const s = m.state.sessions['${SID}']; return JSON.parse(JSON.stringify({ row: s.queued.find(q => q.steer), info: s.info })); })`);
    const seq = info.last_seq + 1;
    seen.push(await tell({ type: 'entry_added', entry: { kind: 'user', seq, ts: Date.now(), content: [{ type: 'text', text: row.text }], client_id: row.client_id } },
      { type: 'session_updated', session: { ...info, last_seq: seq, unread: [seq] } }, { type: 'queue_changed', queued: [] }));
    const given = await readState(p);
    seen.push(await closed('one'), await closed('two'));
    check(seen.join(' ') === want && /Sent$/.test(given), `handed to Claude Code with approvals open, ${how}: "Read now" stays as it was, until the last one is closed`, { seen, want, given });
    await p.close();
  }
  // It can be changed or taken back until it is read, with its pictures and files.
  if (!process.env.MOCK_LEGACY_QUEUE) for (const [label, w, h, mobile] of [['desktop', 1440, 900, false], ['phone', 412, 915, true]]) {
    await mock('/__mock/reset');
    const p = await device(), other = await device();
    await openChat(p, `take back ${label}`, w, h, mobile, 'dark');
    await openChat(other, `take back ${label}, second device`, 1280, 800, false, 'light');
    await hold();
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
    const draft = () => p.eval(`document.querySelector('.pane.focused .composer textarea').value`);
    await typeSend(p, 'Use the staging server.', mobile);
    await until(async () => (await bubbles(p)).length === 1);
    await bubbleAct(p, /staging/, 'Edit');
    check(await until(async () => (await draft()) === 'Use the staging server.' && !(await bubbles(p)).length, 2000), `${label}: Edit brings the message back into the composer`, { draft: await draft(), bubbles: await bubbles(p) });
    check(!(await snap()).queued.length && !(await snap()).entries.some(e => e.kind === 'user' && /staging/.test(e.content[0]?.text)), `${label}: and the agent never gets the old one`);
    await p.type(' Not production.');
    await p.eval(`__mod('lib/workspace.ts').then(m => m.stageAttachments(m.workspace.focused(), [
      { id: 'pic', kind: 'image', name: 'shot.png', mime: 'image/png', data: '${png}', preview: 'data:image/png;base64,${png}', width: 1, height: 1, size: 70 },
      { id: 'txt', kind: 'file', name: 'notes.txt', mime: 'text/plain', data: 'bm90ZXM=', preview: '', width: 0, height: 0, size: 5 }]))`);
    await p.waitFor(`document.querySelectorAll('.pane.focused .composer .attachments > *').length >= 2`);
    if (mobile) await p.click('.pane.focused .send-btn:not(.stop)'); else await p.click('.pane.focused .send-btn:not(.stop)');
    await until(async () => (await bubbles(p)).length === 1);
    const own = () => p.eval(`(() => { const b = ${bubbleSel(/production/)}; return { pictures: b.querySelectorAll('.bubble-img img').length, files: [...b.querySelectorAll('.msg-files > *')].map(f => f.innerText.replace(/\\s+/g, ' ')), state: (b.querySelector('.msg-state span') ?? b.querySelector('.msg-state'))?.textContent ?? '' }; })()`);
    const both = (m) => m.pictures === 1 && m.files.length === 1 && /notes\.txt/.test(m.files[0]), first = await own();
    check(both(first), `${label}: the message shows its picture and its file as soon as it is there`, first);
    // (On its way it says nothing for a second.)
    check(await until(async () => { const m = await own(); return both(m) && m.state === 'Sent'; }, 2500), `${label}: and says Sent while it waits`, await own());
    await p.shot(`${SHOTS}/message-files-${label}.png`);
    check(await until(async () => (await bubbles(other))[0]?.state === '2 attachments · Sent', 2000), `${label}: another device shows the same message and how much is attached`, await bubbles(other));
    await bubbleAct(other, /production/, 'Edit');
    check(await until(() => other.eval(`document.querySelector('.pane.focused .composer textarea').value === 'Use the staging server. Not production.' && document.querySelectorAll('.pane.focused .composer .attachments img').length === 1`), 3000), `${label}: Edit there brings the text and the picture`);
    check(await until(() => other.eval(`document.body.innerText.includes('Attach notes.txt again.')`), 2000), `${label}: and says which file has to be attached again`);
    check(await until(async () => !(await bubbles(p)).length, 2000), `${label}: on the device that sent it the message is gone too`);
    await typeSend(p, 'Never mind.', mobile);
    await until(async () => (await bubbles(p)).length === 1);
    await bubbleAct(p, /Never mind/, 'Remove');
    check(await until(async () => !(await bubbles(p)).length && !(await snap()).queued.length, 2000) && !(await draft()), `${label}: Remove takes it back for good`);
    if (!mobile) {
      // With the keyboard: what was pressed is gone with the message, so the next key goes to the composer.
      await typeSend(p, 'With the keyboard.', mobile);
      await until(async () => (await bubbles(p)).length === 1);
      await p.eval(`${bubbleSel(/keyboard/)}.querySelector('[aria-label="Remove"]').focus()`);
      await p.key('Enter', 'Enter', 0, 13);
      check(await until(async () => !(await bubbles(p)).length, 2000) && await p.eval(`document.activeElement.matches('.pane.focused .composer textarea')`), `${label}: after Remove with the keyboard the composer has it`, await p.eval('document.activeElement.outerHTML.slice(0, 120)'));
    }
    // The tile shows another chat by the time the server has answered: the text goes where it came from.
    const elsewhere = (await rpc('mock_session', { title: 'Another chat', entries: [{ kind: 'user', text: 'Hello' }, { kind: 'assistant', text: 'Hi.' }] })).result.id;
    const show = (id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await typeSend(p, 'Only for this chat.', mobile);
    await until(async () => (await bubbles(p)).length === 1);
    await p.eval(`__mod('lib/store.ts').then(({ api }) => { const real = api.dequeue; api.dequeue = async (...a) => { api.dequeue = real; await new Promise(r => setTimeout(r, 900)); return real(...a); }; })`);
    await bubbleAct(p, /Only for this/, 'Edit');
    await show(elsewhere);
    await until(async () => !(await snap()).queued.length, 3000);
    await sleep(300);
    check(!(await draft()), `${label}: a message taken back for editing never lands in another chat's composer`, await draft());
    await show(SID);
    check(await until(async () => (await draft()) === 'Only for this chat.', 2000), `${label}: it waits in its own`, await draft());
    await p.eval(`document.querySelector('.pane.focused .composer textarea').select()`);
    await p.key('Delete', 'Delete', 0, 46);
    // Read a moment before the tap: it says so and nothing is lost.
    await typeSend(p, 'Too late.', mobile);
    await until(async () => (await bubbles(p)).length === 1);
    await rpc('mock_composer', { mute: { session_id: SID, on: true } });
    await rpc('dequeue', { index: 0 });
    await bubbleAct(p, /Too late/, 'Edit');
    check(await until(() => p.eval(`document.body.innerText.includes('The agent has read it already.')`), 2000) && !(await draft()), `${label}: a message that was just read can't be changed, and it says so`);
    await rpc('mock_composer', { mute: { session_id: SID, on: false }, resync: true });
    await p.close();
    await other.close();
  }
  // Claude Code is given the message at once: in the chat's history from then on, read when it takes it up.
  if (!process.env.MOCK_LEGACY_QUEUE) {
    await mock('/__mock/reset');
    await mock('/__mock/claude-code?state=ready');
    check(!(await rpc('update_session', { model: { provider: 'claude-code', model: 'sonnet' } })).error, 'the chat is on Claude Code');
    const p = await device();
    await openChat(p, 'claude', 412, 915, true, 'dark');
    await hold();
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
    await typeSend(p, 'Check the notes too.', true);
    check(await until(async () => (await readState(p)) === 'Sent' && (await users(p)).at(-1) === 'Check the notes too.', 2000), 'Claude Code: sent, and not read before it takes it up', await readState(p));
    await release();
    check(await until(async () => (await readState(p)) === 'Read', 4000), 'Claude Code: read once it has taken it up');
    await until(async () => (await status(p)) === 'idle');
    check((await readState(p)) === 'Read', 'it still says so when the agent is done: nothing moves');
    await typeSend(p, 'Thanks.', true);
    await until(async () => (await users(p)).at(-1) === 'Thanks.');
    check(!(await p.eval(`document.querySelectorAll('.pane.focused .msg-state').length`)), 'a message to an idle agent needs no word about being read');
    await p.close();
  }
  // An older server stops the turn for a message that is to be read now, and does not start with one when idle.
  {
    await mock('/__mock/reset?legacy_queue=1');
    const p = await device();
    await openChat(p, 'legacy queue', 344, 780, true, 'light');
    await hold();
    await send('Older server', 'follow_up');
    await p.waitFor(`${cardSel(/Older server/)}?.isConnected`);
    await clickIn(p, /Older server/, 'Send now');
    check(await until(async () => (await snap()).queued[0]?.steer), 'index-only steering still works');
    check(await until(async () => (await bubbles(p))[0]?.state === 'Sent' && !(await cards(p)).length, 2000), 'an older server: what goes to the working agent is in the chat too', await bubbles(p));
    await sleep(1800);
    check(!await p.eval(`!!document.querySelector('.msg-now')`), 'an older server: nothing that would stop the turn is offered');
    await send('Kept there', 'follow_up');
    await p.waitFor(`${cardSel(/Kept there/)}?.isConnected`);
    await p.click('.pane.focused .send-btn.stop');
    await until(async () => (await status(p)) === 'idle');
    check(await until(() => p.eval(`document.querySelector('.pane.focused .composer textarea').value === 'Older server' && !(${cardSel(/Older server/)})`), 3000), 'an older server: after Stop the message is in the message box, not in a row that could not send it', await cards(p));
    check(await p.eval(`!!${cardSel(/Kept there/)} && !document.querySelector('.qcard .send-now')`), 'no ineffective Send on a legacy idle queue', await cards(p));
    await p.close();
  }
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 344, 780, true], ["phone-wide", 412, 880, true], ["fold", 840, 760, true]]) {
    for (const theme of ["dark", "light"]) {
      await mock("/__mock/reset");
      await mock("/__mock/mosaics/reset");
      const p = await device();
      await openChat(p, label, w, h, mobile, theme);
      await hold();
      await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
      const ph = await p.eval(`(() => { const t = document.querySelector('.pane.focused .composer textarea'), css = getComputedStyle(t), pen = document.createElement('canvas').getContext('2d'); pen.font = [css.fontWeight, css.fontSize, css.fontFamily].join(' '); return { says: t.placeholder, room: t.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight), needs: Math.ceil(pen.measureText(t.placeholder).width) }; })()`);
      check(ph.says === (w < 370 ? "Message…" : "Message Tessera…") && ph.needs <= ph.room, `${label}: the composer invites a message as always while the agent works, in words that fit beside its buttons (${ph.says})`, ph);
      // (With the cursor in it a browser never shows dots: there the words fit, as checked above.)
      const dots = await p.eval(`(() => { const t = document.querySelector('.pane.focused .composer textarea'), had = document.activeElement === t; t.blur(); const out = [getComputedStyle(t), getComputedStyle(t, '::placeholder')].map(s => s.textOverflow); if (had) t.focus(); return out; })()`);
      check(dots.join() === 'ellipsis,ellipsis', `${label}: where that doesn't fit it ends in dots, not inside a letter`, dots);
      await typeSend(p, "Also check the docs folder when you're done, and summarise what changed in the README over the last two releases, with links to the relevant commits.", mobile, true);
      await typeSend(p, "Then run the linter.", mobile, true);
      await typeSend(p, "/steer skip the benchmarks, they take too long", mobile);
      await typeSend(p, "Say hi in Greek.", mobile);
      await sleep(400);
      let q = await queued(p);
      if (theme === "dark") {
        check(q.filter((x) => !x.steer).length === 2, `${label}: only queue action waits until the turn ends`, q);
        check(q.some((x) => x.steer && /benchmarks/.test(x.text)) && q.some(x => x.steer && /Greek/.test(x.text)), `${label}: Send and /steer both go to the working agent`, q);
      }
      const said = await bubbles(p);
      check(said.map((b) => b.state).join() === ",Sent" && /benchmarks/.test(said[0]?.text) && /Greek/.test(said[1]?.text), `${label} ${theme}: both are in the chat in order, the newest says it was sent`, said);
      check((await cards(p)).length === 2, `${label} ${theme}: only what is for later is a card`, await cards(p));
      const btns = await p.eval(`(() => {
        const c = ${cardSel('/linter/')};
        return [...c.querySelectorAll('.qacts button')].map(b => ({
          label: b.ariaLabel, text: b.innerText.trim(), w: b.offsetWidth, h: b.offsetHeight,
          icon: !!b.querySelector('svg')?.getBoundingClientRect().width, tip: b.dataset.tip,
          tagWords: c.closest('.qcards').previousElementSibling.innerText === 'After this turn' && !c.querySelector('.qtag'), fits: c.scrollWidth <= c.clientWidth,
        }));
      })()`);
      const rows = await lines(p);
      check(rows.length === 2 && rows.every(r => r.h === 44 && r.lines === 1 && r.off < 1) && rows[0].cut && !rows[1].cut, `${label} ${theme}: a waiting message is one line high and everything in it on one height`, rows);
      const columns = await p.eval(`(() => { const mids = e => [...e.querySelectorAll('button')].map(b => { const r = b.getBoundingClientRect(); return r.x + r.width / 2; });
        const row = mids(${cardSel('/linter/')}.querySelector('.qacts')), box = mids(document.querySelector('.pane.focused .comp-actions')).slice(-row.length); return { row, box }; })()`);
      check(columns.row.length === 3 && columns.row.every((x, i) => Math.abs(x - columns.box[i]) < 1), `${label} ${theme}: its buttons stand right above the message box's`, columns);
      const ink = await p.eval(`(() => { const c = ${cardSel("/linter/")}; const a = c.querySelector('.qacts'); return Number(getComputedStyle(a).opacity); })()`);
      check(ink === 1, `${label} ${theme}: available queue actions keep full contrast before hover`, ink);
      const expected = 'Edit,Send now,Remove';
      check(btns.map(b => b.label).join() === expected, `${label}: distinct queue actions`, btns);
      const controls = await p.eval(`__mod('lib/store.ts').then(m => {
        const info = m.state.sessions['${SID}'].info, kind = info.kind;
        const set = (key, value) => m.setState('sessions', '${SID}', 'info', key, value);
        const actions = () => Array.from(${cardSel('/linter/')}.querySelectorAll('.qacts button'), b => b.getAttribute('aria-label'));
        set('kind', 'channel'); const room = actions(); set('kind', kind);
        set('working_for', { session_id: 'parent', call_id: 'call', since: Date.now(), from_seq: 0 });
        const handoff = actions(); set('working_for', undefined);
        set('kind', 'subagent'); const helper = actions(); set('kind', kind);
        set('status', 'awaiting_approval'); const approval = actions(); set('status', 'running');
        set('parent_id', 'fork'); const fork = actions(); set('parent_id', undefined);
        m.setState('sessions', '${SID}', 'approvals', [{ id: 'test-ask', call_id: 'test-call', tool: 'write', summary: 'Save a file', reason: 'Needs approval', arguments: {} }]);
        const card = actions(); m.setState('sessions', '${SID}', 'approvals', []);
        const scoped = m.state.server.scoped_stop;
        m.setState('server', 'scoped_stop', false); const old = actions(); m.setState('server', 'scoped_stop', scoped);
        return { room, handoff, helper, approval, card, old, fork, restored: actions() };
      })`);
      check([controls.room, controls.handoff].every(a => a.join() === 'Edit,Remove'), `${label}: nothing to send in a busy channel and during a handoff`, controls);
      check([controls.helper, controls.approval, controls.card, controls.old, controls.fork, controls.restored].every(a => a.join() === expected), `${label}: Send now stops nothing, so it is there in a helper, a fork, at an approval and on an older server`, controls);
      const tile = await p.eval(`Math.round(document.querySelector('.pane.focused').getBoundingClientRect().width)`);
      const wide = tile > 560;
      check(btns.every(b => b.fits && b.tagWords && b.text === '' && b.icon), `${label}: while the agent works its actions are signs, and they fit (tile ${tile}px)`, btns);
      check(btns[1]?.tip === 'Send now', `${label}: the tooltip says what the button does`, btns);
      if (mobile) check(btns.every((b) => b.w >= 44 && b.h >= 44), `${label} ${theme}: all queue controls have real 44px touch targets`, btns);
      await sleep(250);
      await p.shot(`${SHOTS}/queue-cards-${label}-${theme}.png`);
      if (theme === "dark") {
        // inline edit of the second follow-up
        const still = await spots(p, cardSel("/linter/"));
        await clickIn(p, "/linter/", "Edit");
        await until(() => p.eval(`!!document.querySelector('.qcard.editing button[aria-label^="Attach"]')`));
        const moved = await spots(p, `document.querySelector('.qcard.editing')`);
        check(moved.buttons.every(y => Math.abs(y - still.buttons[0]) < 1) && (!wide || Math.abs(moved.x - still.x) < 1 && Math.abs(moved.line - still.line) < 2),
          `${label}: a row that is edited keeps its label, its first line and its buttons where they were`, { still, moved });
        const save = await p.eval(`(() => { const b = document.querySelector('.qcard.editing .qbtn.primary'), s = getComputedStyle(b, '::before'); return { h: b.offsetHeight, around: getComputedStyle(b).backgroundColor, seen: parseFloat(s.height), ink: s.backgroundColor }; })()`);
        check(save.h === 44 && save.seen === 32 && save.around === 'rgba(0, 0, 0, 0)' && save.ink !== save.around, `${label}: Save is 32px to the eye and 44px to the finger, as the message box's buttons`, save);
        if (mobile) {
          const editTargets = await p.eval(`(() => { const c = document.querySelector('.pane.focused .qedit').closest('.qcard'); return [...c.querySelectorAll('.qbtn')].map(b => { const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), w: r.width, h: r.height }; }); })()`);
          check(editTargets.length === 3 && editTargets.every(b => b.w >= 44 && b.h >= 44), `${label} ${theme}: queue Attach, Save and Cancel also have real 44px touch targets`, editTargets);
        }
        await p.shot(`${SHOTS}/queue-editing-${label}-${theme}.png`);
        await p.eval(`(() => { const t = document.querySelector('.pane.focused .qinput'); t.select(); })()`);
        await p.type("Then run the linter and fix warnings.");
        // (On a phone Enter is a line more, as in the message box.)
        const phone = await p.eval(`__mod('lib/util.ts').then(m => m.phoneScreen())`);
        await p.key("Enter", "Enter", 0, 13);
        if (phone) {
          check(await p.eval(`document.querySelector('.pane.focused .qinput')?.value`) === "Then run the linter and fix warnings.\n", `${label}: Enter is a new line in what is edited, on a phone`);
          await p.key("Backspace", "Backspace", 0, 8);
          await pressSave(p);
        }
        await sleep(500);
        q = await queued(p);
        check(q.some((x) => x.text === "Then run the linter and fix warnings." && !x.steer), `${label}: edit saved with ${phone ? "Save" : "Enter"}`, q);
        // Esc cancels an edit
        await clickIn(p, "/docs folder/", "Edit");
        await sleep(150);
        await p.type(" NOPE");
        await p.key("Escape", "Escape", 0, 27);
        await sleep(300);
        q = await queued(p);
        check(!q.some((x) => /NOPE/.test(x.text)), `${label}: Esc cancels the edit`, q);
        // Send now: from the card into the chat
        await clickIn(p, "/linter/", "Send now");
        check(await until(async () => (await bubbles(p)).at(-1)?.text === "Then run the linter and fix warnings." && !(await cards(p)).some((x) => /linter/.test(x.text)), 2000), `${label}: Send now moves it from the cards into the chat`, await bubbles(p));
        q = await queued(p);
        check(q.some((x) => /linter/.test(x.text) && x.steer) && (await status(p)) === "running", `${label}: and nothing stops for it`, q);
        await p.shot(`${SHOTS}/queue-steered-${label}-${theme}.png`);
        // remove
        await bubbleAct(p, "/linter/", "Remove");
        await sleep(500);
        q = await queued(p);
        check(!q.some((x) => /linter/.test(x.text)), `${label}: Remove withdrew it`, q);
        const shown = [...await cards(p), ...await bubbles(p)];
        check(shown.length === q.length, `${label}: cards and messages match the queue after animations (${shown.length}/${q.length})`, shown);
      }
      check(!(await users(p)).includes("Say hi in Greek."), `${label}: the update waits for the in-flight step`);
      await release();
      check(await until(async () => (await users(p)).includes("Say hi in Greek.")), `${label}: default send delivered after the step`);
      check(await until(async () => (await readState(p)) === "Read" && !(await bubbles(p)).length), `${label}: it was read, and is there once`);
      const delivered = await until(async () => {
        const said = await users(p);
        return said.findIndex(x => x.startsWith("Also check the docs folder")) > said.indexOf("Say hi in Greek.");
      });
      check(delivered, `${label}: explicit follow-up delivered later`, await users(p));
      await p.close();
    }
  }

  // Attachment edits are staged until save. Hold the agent busy while exercising the edit.
  for (const legacy of process.env.MOCK_LEGACY_QUEUE ? [true] : [false, true]) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const c = await wsClient(legacy ? "old-queue" : "queue-attachments");
    if (legacy) await c.rpc("mock_composer", { legacy_queue: true });
    await c.rpc("mock_harness", { compacting: SID, after: 1, for: 120000 });
    await sleep(120);
    await c.rpc("send", {
      session_id: SID, content: [{ type: "text", text: "Review the photos" }], delivery: "follow_up",
      attachments: [
        { name: "old.png", mime: "image/png", data: png },
        { name: "notes.txt", mime: "text/plain", data: "bm90ZXM=" },
      ],
    });
    const p = await device();
    await openChat(p, legacy ? "older server" : "attachments", 344, 882, true, "dark");
    await until(() => p.eval(`!!document.querySelector('.qcard button[aria-label="Edit"]')`));
    await clickIn(p, "/Review the photos/", "Edit");
    const input = ".qcard.editing .qinput", attach = '.qcard.editing button[aria-label="Attach a photo or file"]';
    if (legacy) {
      check(!await p.eval(`!!document.querySelector(${JSON.stringify(attach)})`), "old server: hide Attach");
      await p.type(" again");
      await pressSave(p);
      const updated = await until(async () => (await queued(p)).find(x => x.text === "Review the photos again"));
      check(updated?.attachments === 2, "old server: text edit still works and keeps files", updated);
    } else {
      const ready = () => p.eval(`!!document.querySelector(${JSON.stringify(attach)})`);
      check(await until(ready), "queued edit: attachment controls loaded");
      const images = () => p.eval(`[...document.querySelectorAll('.qcard.editing img')].map(i => [i.alt, i.naturalWidth])`);
      check(await until(async () => (await images()).some(([name, width]) => name === "old.png" && width)), "queued edit: existing thumbnail loads");
      await p.click('.qcard.editing [aria-label="View old.png"]');
      check(await until(() => p.eval(`document.querySelector('.lightbox-view .lb-img')?.naturalWidth > 0`)), "queued edit: a press on it shows it large");
      await p.key("Escape", "Escape", 0, 27);
      check(await until(() => p.eval(`!document.querySelector('.lightbox-view')`)) && await p.eval(`!!document.querySelector('.qcard.editing')`), "queued edit: Escape closes the picture, and the message is still being edited");
      await p.click('.qcard.editing [aria-label="Remove old.png"]');
      await p.click('.qcard.editing .qbtn:not(.primary):not(.icon)');
      check((await queued(p))[0]?.attachments === 2, "queued edit: Cancel keeps the original files");
      await clickIn(p, "/Review the photos/", "Edit");
      await until(ready);
      await p.click('.qcard.editing [aria-label="Remove old.png"]');
      await p.send("Page.setInterceptFileChooserDialog", { enabled: true });
      await p.click(attach);
      check(await p.eval(`[...document.querySelectorAll('.attach-pop .menu-item')].some(b => b.textContent.includes('Take photo'))`), "queued edit: touch picker offers the composer camera action");
      let stop;
      const chooser = new Promise(resolve => {
        stop = p.on("Page.fileChooserOpened", resolve);
        setTimeout(() => resolve(null), 5000).unref();
      });
      await p.click('.attach-pop .menu-item:nth-child(2)');
      const picked = await chooser;
      stop();
      check(!!picked, "queued edit: Photos & files opens the native chooser input");
      const path = `${SCRATCH}/picker.png`;
      fs.writeFileSync(path, Buffer.from(png, "base64"));
      if (picked) await p.send("DOM.setFileInputFiles", { files: [path], backendNodeId: picked.backendNodeId });
      check(await until(async () => (await images()).some(([name, width]) => name === "picker.png" && width)), "queued edit: picker picture shows a thumbnail");
      const add = (way, name, type, large = false) => p.eval(`(() => {
        const target = document.querySelector(${JSON.stringify(input)});
        const dt = new DataTransfer();
        const bytes = ${large ? "new Uint8Array((25 << 20) + 1)" : type === "image/png" ? `Uint8Array.from(atob('${png}'), c => c.charCodeAt(0))` : "'draft notes'"};
        dt.items.add(new File([bytes], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} }));
        target.dispatchEvent(${way === "paste" ? "new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })" : "new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })"});
      })()`);
      await add("paste", "pasted.png", "image/png");
      check(await until(async () => (await images()).some(([name, width]) => name === "pasted.png" && width)), "queued edit: paste picture shows a thumbnail");
      await add("drop", "dropped.png", "image/png");
      check(await until(async () => (await images()).some(([name, width]) => name === "dropped.png" && width)), "queued edit: drop picture shows a thumbnail");
      await add("drop", "draft.txt", "text/plain");
      check(await until(() => p.eval(`!!document.querySelector('.qcard.editing [aria-label="Remove draft.txt"]')`)), "queued edit: dropped file shows its name");
      await add("drop", "large.bin", "application/octet-stream", true);
      check(await until(() => p.eval(`document.body.innerText.includes('large.bin is larger than 25 MB')`), 5000), "queued edit: over-limit file refused with the composer message");
      await p.eval(`document.querySelector(${JSON.stringify(input)}).focus()`);
      await p.type(" carefully");
      await p.click(".qcard.editing .qbtn.primary");
      const changed = await until(async () => (await queued(p)).find(x => x.text === "Review the photos carefully"));
      check(changed?.attachments === 5, "queued edit: saved text and 5 attachments together", changed);
      check(await p.eval(`document.querySelector('.qcard .qatt')?.getAttribute('aria-label') === '5 attachments'`), "queued edit: collapsed card has the new count");
      check((await lines(p)).every(r => r.h === 44 && r.lines === 1 && r.off < 1), "queued edit: with files it is one line on one height too", await lines(p));
      await clickIn(p, /Review the photos/, 'Send now');
      const delivered = await until(async () => {
        const { result } = await c.rpc("get_session", { session_id: SID });
        return result.entries.find(e => e.kind === "user" && e.content[0]?.text === "Review the photos carefully")?.content;
      }, 5000);
      const body = delivered?.map(p => p.text).join(" ") ?? "";
      check(delivered?.filter(p => p.type === "image").length === 3 && /notes.txt/.test(body) && /draft.txt/.test(body) && !/old.png|large.bin/.test(body), "queued edit: the delivered message has the saved pictures and files");
    }
    await p.close();
    c.close();
  }

  // Keyboard: Ctrl+Shift+Enter queues. Stop was pressed to say something else: what waited for the end of the
  // turn is in the message box again. Is something being written there, its row stays and says Send.
  {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await openChat(p, 'keys', 1440, 900, false, 'dark');
    await hold();
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
    await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
    await p.type('Keep this for later.');
    await p.key('Enter', 'Enter', 2 | 8, 13);
    check(await until(async () => (await queued(p)).some(q => q.text === 'Keep this for later.' && !q.steer)), 'Ctrl+Shift+Enter queues, never interrupts');
    const box = () => p.eval(`document.querySelector('.pane.focused .composer textarea').value`);
    await p.click('.pane.focused .send-btn.stop');
    check(await until(async () => (await status(p)) === 'idle'), 'Stop stops the held step');
    check(await until(async () => (await box()) === 'Keep this for later.' && !(await queued(p)).length && !(await cards(p)).length, 3000), 'Stop: the queued message is in the empty message box again, and only there', { box: await box(), queued: await queued(p) });
    check(await p.eval(`document.activeElement === document.querySelector('.pane.focused .composer textarea')`), 'Stop: the keyboard goes on there');
    await sleep(800);
    check(!(await users(p)).includes('Keep this for later.'), 'Stop: nothing goes out by itself');
    // And while something is being written.
    await hold();
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
    await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
    await p.key('Enter', 'Enter', 2 | 8, 13);
    await until(async () => (await queued(p)).length === 1);
    await p.type('What about the shed');
    await p.click('.pane.focused .send-btn.stop');
    await until(async () => (await status(p)) === 'idle');
    await sleep(800);
    check((await box()) === 'What about the shed' && (await queued(p)).some(q => q.text === 'Keep this for later.'), 'Stop: what is being written stays as it is, and the queued message where it was', { box: await box(), queued: await queued(p) });
    check(await until(async () => (await cards(p))[0]?.tag === 'Not sent yet'), 'with nothing running, the card says it is not sent, not that it goes after this turn');
    if (!process.env.MOCK_LEGACY_QUEUE) {
      check(await p.eval(`${cardSel(/Keep this for later/)}.querySelector('.send-now').innerText.trim() === 'Send'`), 'and it has Send on it, in words');
      await clickIn(p, /Keep this for later/, 'Send');
      check(await until(async () => (await users(p)).includes('Keep this for later.') && !(await queued(p)).length), 'Send delivers a retained card from idle');
    }
    await p.close();
  }

  // Stop hands the turn to what was said for now. On the phone: a message sent while the agent
  // works and a message queued for later both wait; Stop starts the next turn with the first one
  // at once (nothing else to send) and the one for later is still a card.
  if (!process.env.MOCK_LEGACY_QUEUE) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await openChat(p, 'stop hands over', 412, 915, true, 'dark');
    await hold();
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
    await typeSend(p, 'Wait, do this instead.', true);
    await typeSend(p, 'And this afterwards.', true, true);
    check(await until(async () => (await queued(p)).length === 2), 'phone: a message for now and one for later both wait while a step is held', await queued(p));
    const acts = await p.eval(`[...${cardSel('/afterwards/')}.querySelectorAll('.qacts button')].map(b => ({ label: b.getAttribute('aria-label'), w: b.offsetWidth, h: b.offsetHeight }))`);
    check(acts.some(a => a.label === 'Send now' && a.w >= 44 && a.h >= 44), 'phone: the queued card offers Send now', acts);
    await p.click('.pane.focused .send-btn.stop');
    check(await until(async () => (await users(p)).includes('Wait, do this instead.')), 'Stop: what was said for now starts the next turn, with nothing else to send', await users(p));
    check(await until(async () => { const q = await queued(p); return q.length === 1 && q[0].text === 'And this afterwards.' && !q[0].steer; }), 'Stop: the message for after the turn is still a card', await queued(p));
    check(await until(async () => (await status(p)) !== 'idle' || (await users(p)).at(-1) === 'Wait, do this instead.'), 'Stop: the chat goes on with that message');
    // Stopped again with nothing else to go on with: now it comes back, without calling the keyboard up.
    await p.eval(`document.activeElement?.blur()`);
    await p.click('.pane.focused .send-btn.stop').catch(() => {});
    check(await until(async () => (await p.eval(`document.querySelector('.pane.focused .composer textarea').value`)) === 'And this afterwards.' && !(await queued(p)).length, 4000), 'phone, stopped for good: the message for after the turn is in the message box', await queued(p));
    check(await p.eval(`document.activeElement === document.body`), 'phone: and the keyboard stays down');
    await p.close();
  }

  // Reconnect mid-turn and a snapshot crossing a turn's last events: the card still goes,
  // on this device and a second one.
  {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    const p2 = await device();
    await openChat(p, "race", 1440, 900, false, "dark");
    await openChat(p2, "race-2", 375, 812, true, "light");
    const c2 = await wsClient("queue-race");
    await hold();
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
    await typeSend(p, "Say hi in Greek.", false);
    await sleep(300);
    check((await bubbles(p2)).length === 1, "second device: shows the same message", await bubbles(p2));
    // Events lost while this device was away: the follow-up is delivered meanwhile.
    await c2.rpc("mock_composer", { mute: { session_id: SID, on: true } });
    await sleep(100);
    await release();
    await until(async () => (await snap()).entries.some(e => e.kind === "user" && e.content[0]?.text === "Say hi in Greek."));
    check((await bubbles(p)).some((x) => /Greek/.test(x.text)), "reconnect: (with its events lost, the message still waits)");
    await c2.rpc("mock_composer", { mute: { session_id: SID, on: false }, resync: true });
    check(await until(async () => !(await bubbles(p)).length && (await users(p)).filter((x) => /Greek/.test(x)).length === 1, 5000), "reconnect: after a resync the message is in the history, once", await bubbles(p));
    check(await until(async () => !(await bubbles(p2)).length, 5000), "second device: there too", await bubbles(p2));
    // A snapshot asked before the delivery arrives after it (stale): it must not wait again.
    check(await until(async () => (await snap()).info.status === "idle"), "first turn done");
    await hold();
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
    await typeSend(p, "Then run the linter.", false);
    await c2.rpc("mock_composer", { slow_snapshots: 1500, resync: true });
    await sleep(150);
    await release();
    await sleep(2200);
    const mid = await bubbles(p);
    await sleep(2000);
    const end = await bubbles(p);
    check(!end.length && (await users(p)).at(-1) === "Then run the linter.", "snapshot race: the read message does not wait again", { mid, end });
    check(!(await bubbles(p2)).length, "second device: nothing waits", await bubbles(p2));
    await c2.rpc("mock_composer", { slow_snapshots: 0 });
    await p.eval(`document.querySelector('.pane.focused .send-btn.stop')?.click()`);
    await sleep(400);
    c2.close();
    console.log("race errors", p.errors, p2.errors);
    await p.close();
    await p2.close();
  }
  if (!process.env.MOCK_LEGACY_QUEUE) {
    await mock('/__mock/reset');
    const p = await device();
    await openChat(p, 'stale cards', 1440, 900, false, 'dark');
    await hold();
    await send('Already removed', 'follow_up');
    await send('Send this message', 'follow_up');
    await send('Remove this message', 'follow_up');
    await rpc('send', {
      content: [{ type: 'text', text: 'Keep this picture' }], delivery: 'follow_up',
      attachments: [{ name: 'keep.png', mime: 'image/png', data: png }],
    });
    await p.waitFor(`${cardSel(/Keep this picture/)}?.isConnected`);
    await rpc('mock_composer', { mute: { session_id: SID, on: true } });
    const first = (await snap()).queued[0];
    await rpc('dequeue', { index: 0, id: first.edit_id });
    await clickIn(p, /Send this message/, 'Send now');
    let now = await snap();
    check(now.queued[0]?.text === 'Send this message' && now.queued[0]?.steer && !now.queued[1]?.steer, 'Send on the stale card moves that card, not the new occupant of its position', now.queued);
    await clickIn(p, /Remove this message/, 'Remove');
    now = await snap();
    check(now.queued.map(q => q.text).join(',') === 'Send this message,Keep this picture' && now.queued[1].attachments === 1, 'Remove on the stale card hits its own message, not the next card with its picture', now.queued);
    await clickIn(p, /Already removed/, 'Remove');
    check((await snap()).queued.map(q => q.text).join(',') === 'Send this message,Keep this picture', 'a removed id never falls back to another card');
    check(await until(() => p.eval(`document.body.textContent.includes('that message is no longer queued')`), 5000), 'a stale removed id explains what happened');
    await clickIn(p, /Already removed/, 'Send now');
    check(await until(() => p.eval(`document.body.innerText.includes('Could not send it') && !${cardSel(/Already removed/)}`), 5000), 'a stale Send now refreshes the queue without sending a neighbour');
    await rpc('dequeue', { index: 0 });
    await clickIn(p, /Keep this picture/, 'Send now');
    await release();
    const sent = await until(async () => (await snap()).entries.find(e => e.kind === 'user' && e.content[0]?.text === 'Keep this picture'), 3000);
    check(sent?.content.some(c => c.type === 'image') && !(await snap()).queued.length, 'Send now follows the card id, including its image, across a second index shift');
    await p.close();
  }
  c.close();
  finish();
});
