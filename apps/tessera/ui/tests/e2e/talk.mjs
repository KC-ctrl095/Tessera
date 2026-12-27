// Saying something to a working agent, by the clock: whatever it is at, the message is read within seconds,
// what it says to that stands right under the message at once and stays there, and the work goes on: while
// it runs, once it has folded, and after the chat is opened again. In a chat of Tessera's own and in one on
// Claude Code. The times are the app's and the mock's (its model thinks for a second before it speaks).
import path from 'node:path';
import { SHOTS, check, device, finish, mock, run, signIn, sleep, unfold, wsClient } from './cdp.mjs';

const SID = 'ses_7d3a91e5c4b2';
const pane = '.pane.focused';
const SAID = 'The deadline is five o’clock.';
const SIZE = { desktop: [1440, 900, false, 1], phone: [412, 915, true, 2.625], cover: [344, 882, true, 2.625], fold: [693, 769, true, 2.625], laptop: [1316, 822, false, 1.25] };
const seen = [];

/** What stands under the message from its bubble on, top to bottom, and what the chat is doing. */
const look = (p) => p.eval(`__mod('lib/store.ts').then(m => {
  const s = m.state.sessions['${SID}'];
  // (The end marker is no row: it holds the page's own room.)
  const rows = [...document.querySelectorAll('${pane} .transcript-inner > :not(.transcript-end)')].filter(r => r.offsetHeight);
  const at = rows.findLastIndex(r => r.querySelector('.msg-user')?.innerText.includes(${JSON.stringify(SAID)}));
  const kind = (r) => r.matches('.work-history, .work-note') || r.querySelector('.work-history, .work-note') ? 'work' : r.querySelector('.msg-user') ? 'message' : r.matches('.turn-fold') || r.querySelector('.turn-fold') ? 'line' : r.querySelector('.msg-assistant') ? 'words' : r.querySelector('.turn-foot') ? 'foot' : 'other';
  const box = (r) => { const b = r?.getBoundingClientRect(); return b && { top: Math.round(b.top), bottom: Math.round(b.bottom) }; };
  const under = at < 0 ? [] : rows.slice(at + 1).map(r => ({ kind: kind(r), text: r.innerText.trim(), ...box(r) }));
  const state = rows[at]?.querySelector('.msg-state'), now = rows[at]?.querySelector('.msg-now');
  return { at, state: (state?.querySelector('span') ?? state)?.innerText.trim() ?? '', now: !!now && getComputedStyle(now).visibility === 'visible', message: box(rows[at]), under,
    status: s.info.status, jobs: s.info.background_jobs ?? 0, asks: s.approvals.length, view: box(document.querySelector('${pane} .transcript')),
    waits: s.queued.length, unread: s.info.unread?.length ?? 0,
    steps: s.entries.filter(e => e.kind === 'tool_result').length, notes: s.entries.filter(e => e.kind === 'assistant').length };
})`);
/** The answer: words right under the message, nothing between them. */
const answer = (s) => s.under[0]?.kind === 'words' && /^Got it/.test(s.under[0].text) ? s.under[0] : undefined;
async function until(fn, ms) {
  for (const end = Date.now() + ms; ;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(60);
  }
}

/** From here on, whatever changes from one painted frame to the next: how often the message stands there, where and how
 *  tall, and whether the approval, "Read now" and words of an answer are there. */
const film = (p) => p.eval(`(() => {
  const from = performance.now(), film = window.__film = [];
  __paints(() => {
    const all = [...document.querySelectorAll('${pane} .transcript-inner > *')], rows = all.filter(r => r.querySelector('.msg-user')?.textContent.includes(${JSON.stringify(SAID)}));
    const r = rows.at(-1)?.getBoundingClientRect(), b = rows.at(-1)?.querySelector('.msg-now');
    const s = { n: rows.length, top: Math.round(r?.top), h: Math.round(r?.height), card: !!document.querySelector('${pane} .approval'), now: !!b && getComputedStyle(b).visibility === 'visible',
      said: all.slice(all.indexOf(rows.at(-1)) + 1).some(r => r.querySelector('.msg-assistant')?.textContent.startsWith('Got it')) };
    if (Object.keys(s).some(k => s[k] !== film.at(-1)?.[k])) film.push({ t: Math.round(performance.now() - from), ...s });
    return window.__film !== film;
  });
})()`);
const filmed = (p) => p.eval('(() => { const film = window.__film; window.__film = null; return film; })()');
/** Until its answer comes, the message is there in every frame, as tall as it was and in its place. Then it only goes up. */
const stays = (frames) => {
  const [first] = frames, until = frames.filter((f) => !f.said);
  return until.length < frames.length && until.every((f) => f.n === 1 && f.h === first.h && Math.abs(f.top - first.top) <= 1) && frames.every((f) => f.top <= first.top + 1);
};

async function talk(p, touch) {
  await p.eval(`document.querySelector('${pane} .composer textarea').focus()`);
  await p.type(SAID);
  const at = Date.now();
  if (touch) await p.click(`${pane} .send-btn:not(.stop)`);
  else await p.key('Enter', 'Enter', 0, 13);
  return at;
}

/** The chat on a device of that `size`, with the agent well into something long. */
async function begin(size, claude, on, wait) {
  const [w, h, touch, dpr] = SIZE[size];
  await mock('/__mock/reset');
  const { rpc, close } = await wsClient(`talk ${size} ${on}`);
  if (claude) {
    await mock('/__mock/claude-code?state=ready');
    await rpc('update_session', { session_id: SID, model: { provider: 'claude-code', model: 'sonnet' } });
  }
  const p = await device();
  await p.viewport(w, h, touch, dpr);
  await signIn(p, `talk ${size}`);
  await p.theme(process.env.THEME ?? (touch ? 'dark' : 'light'));
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${SID}', { pane: m.workspace.focused() }))`);
  await rpc('mock_composer', { work: { session_id: SID, on } });
  await p.waitFor(wait, 8000);
  await sleep(900);
  return { p, touch, leave: async () => { await p.close(); close?.(); } };
}

/** The card goes, however it is answered (`presses`, one after the other): what stands over it doesn't move until the answer comes. */
async function still(size, claude, ...presses) {
  const at = `${size}, ${claude ? 'Claude Code' : 'Tessera'}, ${presses.join(', ')}: `;
  const { p, touch, leave } = await begin(size, claude, presses.length > 1 ? 'asks' : 'ask', streams('text'));
  try {
    await talk(p, touch);
    for (const [i, press] of presses.entries()) {
      const open = `document.querySelector('${pane} .approval .approval-summary')?.textContent.includes('${['compiler', 'linker'][i]}')`;
      await p.waitFor(open, 9000);
      await sleep(900);
      if (!i) await film(p);
      await p.click(press === 'now' ? `${pane} .msg-now` : `${pane} .approval [data-answer="${press}"]`);
    }
    await until(async () => answer(await look(p)), 9000);
    const frames = await filmed(p);
    check(stays(frames), `${at}nothing moves as the card goes: the message stays where it is until its answer comes`, frames);
  } finally {
    await leave();
  }
}

/** Written over the open card, which goes for it: the message doesn't fall back into the card's place. */
async function over(size, claude) {
  const { p, touch, leave } = await begin(size, claude, 'approval', asks);
  try {
    await film(p);
    await talk(p, touch);
    await until(async () => answer(await look(p)), 9000);
    const frames = await filmed(p), at = frames.findLastIndex((f) => f.card), [last, ...after] = frames.slice(at);
    // (Its word Sent can come in the frame in which the card goes: then it is taller from there on, in the same place.)
    check(last?.n === 1 && stays([{ ...last, h: after[0]?.h }, ...after]), `${size}, ${claude ? 'Claude Code' : 'Tessera'}, written instead of an answer: nothing moves as the card goes: the message stays where it is until its answer comes`, frames);
  } finally {
    await leave();
  }
}

/** Send while it is at `on`, and follow what happens to the message, its answer and the work. */
async function scene(size, claude, on, wait) {
  const at = `${size}, ${claude ? 'Claude Code' : 'Tessera'}, at ${on}: `;
  const { p, touch, leave } = await begin(size, claude, on.split('-')[0], wait);
  try {
    const before = await look(p);
    let sent = await talk(p, touch);
    if (on.startsWith('ask')) {
      // It wants a yes or a no, which the message can't be: that was sent before it.
      await film(p);
      await until(async () => (await look(p)).asks, 9000);
      await sleep(900);
      const over = await look(p), opened = await filmed(p), card = opened.find((f) => f.card), now = opened.find((f) => f.card && f.now);
      check(over.asks === 1 && over.state === 'Sent', `${at}an approval that opens over the message stays open`, over);
      check(over.now && now?.t - card?.t < 300, `${at}and "Read now" is there with it, beside the message`, opened);
      check(claude ? !over.waits && over.unread === 1 : over.waits === 1 && !over.unread, `${at}the message ${claude ? 'is with Claude Code' : 'waits in the queue'}, not read`, over);
      await p.shot(path.join(SHOTS, `talk-${size}-${claude ? 'claude' : 'own'}-ask-open.png`));
      const press = (how) => { sent = Date.now(); return how(); };
      if (on === 'ask') await press(() => p.click(`${pane} .approval [data-answer="allow"]`));
      else {
        if (!over.now) return;
        await film(p);
        if (touch) { const b = await p.box(`${pane} .msg-now`); await press(() => p.tap(b.cx, b.cy)); }
        else {
          for (let i = 0; i < 40 && !await p.eval(`document.activeElement.matches('.msg-now')`); i++) await p.key('Tab', 'Tab', 8, 9);
          await press(() => p.key('Enter', 'Enter', 0, 13));
        }
      }
    }
    const read = await until(async () => { const s = await look(p); return s.state === 'Read' && s; }, 9000);
    const readAt = Date.now() - sent;
    const said = await until(async () => { const s = await look(p); return answer(s) && s; }, 9000);
    const saidAt = Date.now() - sent;
    seen.push({ at: on, chat: claude ? 'Claude Code' : 'Tessera', size, read: readAt, answered: saidAt });
    check(read && readAt < 5000, `${at}the message is read within seconds`, readAt);
    check(said && saidAt < 6000, `${at}and answered right under it, within seconds`, said ? saidAt : await look(p));
    if (!said) return;
    if (on === 'ask-now') {
      const steps = await filmed(p);
      check(stays(steps), `${at}nothing moves as the approval goes: the message stays where it is until its answer comes`, steps);
      if (!touch) check(await p.eval(`document.activeElement === document.querySelector('${pane} .composer textarea')`), `${at}pressed with a key, the keyboard goes on in the message box`);
    }
    check(said.status === 'running' && !said.asks, `${at}the agent is still at work, and nothing is open over the message`, said);
    if (on === 'command') check(said.jobs === 1, `${at}the command it ran goes on in the background`, said.jobs);
    const whole = await until(async () => { const s = await look(p); return answer(s)?.text.includes(SAID.slice(0, -1)) && s; }, 4000) || said;
    check(whole.under.filter((r) => r.kind === 'line').length === 1, `${at}one line under the answer says what it does now`, whole.under);
    if (process.env.THEME || size === 'phone') await p.shot(path.join(SHOTS, `talk-${size}-${claude ? 'claude' : 'own'}-${on}-answered.png`));
    // The work goes on: notes and steps come and go. The answer must not move, change or leave.
    const first = answer(whole), moves = new Set(), lost = [];
    const next = await until(async () => {
      const s = await look(p), a = answer(s);
      if (!a) lost.push(s.under.map((r) => `${r.kind}: ${r.text.slice(0, 40)}`));
      else { moves.add(s.message.bottom - a.top); if (!a.text.startsWith(first.text)) lost.push(a.text); }
      return s.notes >= before.notes + 2 && s.steps >= before.steps + 2 && s;
    }, 14000);
    check(next && next.status === 'running', `${at}the work goes on with its next steps`, next);
    if (process.env.THEME || size === 'phone') await p.shot(path.join(SHOTS, `talk-${size}-${claude ? 'claude' : 'own'}-${on}-later.png`));
    const end = await until(async () => {
      const s = await look(p);
      if (!answer(s)) lost.push(s.under.map((r) => `${r.kind}: ${r.text.slice(0, 40)}`));
      return s.status === 'idle' && s;
    }, 20000);
    await sleep(700);
    const over = await look(p);
    check(!lost.length && moves.size === 1, `${at}and the answer stays where it is, through all of them`, { lost: lost.slice(0, 2), moves: [...moves] });
    const rows = (s) => s.under.map((r) => r.kind).filter((k) => k !== 'foot' && k !== 'work').join(), order = rows(over);
    check(end && order === 'words,line,words' && answer(over) && /every test passes/.test(over.under.findLast((r) => r.kind === 'words').text),
      `${at}when it is done: the message, its answer, the work in one line, the result`, over.under);
    if (process.env.THEME || size === 'phone') await p.shot(path.join(SHOTS, `talk-${size}-${claude ? 'claude' : 'own'}-${on}-done.png`));
    await p.reload();
    const again = await until(async () => { const s = await look(p).catch(() => undefined); return s && answer(s) && s.under.length >= order.split(',').length && s; }, 9000);
    check(again && rows(again) === order, `${at}opened again it reads the same`, again?.under);
    if (on === 'approval' || on === 'ask-now') {
      // Closed for the message, whichever way: what it asked for says so in the work.
      await unfold(p);
      const step = await p.eval(`[...document.querySelectorAll('${pane} .step-words')].find((e) => /install/i.test(e.title))?.parentElement.innerText`);
      check(/not run/.test(step), `${at}what the approval asked for was not run, and the work says so`, step);
    }
    check(!p.errors.length, `${at}no page errors`, p.errors.slice(0, 2));
  } finally {
    await leave();
  }
}

const line = `document.querySelector('${pane} .turn-fold.live')`;
const running = `__mod('lib/store.ts').then(m => Object.keys(m.state.sessions['${SID}']?.running ?? {}).length > 0)`;
const streams = (type) => `__mod('lib/store.ts').then(m => m.state.sessions['${SID}']?.streaming?.content.some(p => p?.type === '${type}' && p.text.length > 60))`;
const asks = `__mod('lib/store.ts').then(m => m.state.sessions['${SID}']?.info.status === 'awaiting_approval')`;

run(async () => {
  const only = process.env.ONLY?.split(',');
  const want = (size, on) => !only || only.includes(`${size}:${on}`) || only.includes(size) || only.includes(on);
  for (const claude of [false, true]) {
    for (const size of ['phone', 'desktop']) if (want(size, 'command')) await scene(size, claude, 'command', running);
    if (want('phone', 'thought')) await scene('phone', claude, 'thought', streams('thinking'));
  }
  for (const on of ['job', 'helpers']) if (want('phone', on)) await scene('phone', false, on, running);
  for (const on of ['approval', 'question']) if (want('phone', on)) await scene('phone', false, on, asks);
  if (want('phone', 'ask')) await scene('phone', false, 'ask', streams('text'));
  for (const claude of [false, true]) for (const size of ['phone', 'desktop']) if (want(size, 'ask-now')) await scene(size, claude, 'ask-now', streams('text'));
  for (const claude of [false, true]) {
    for (const size of ['desktop', 'phone', 'cover', 'fold']) if (want(size, 'still')) await still(size, claude, 'allow');
    if (want('desktop', 'still')) await still('desktop', claude, 'allow', 'allow');
    if (want('phone', 'still')) await still('phone', claude, 'deny');
    for (const size of ['desktop', 'phone', claude ? 'fold' : 'cover']) if (want(size, 'over')) await over(size, claude);
  }
  console.log(`times (ms from Send): ${JSON.stringify(seen)}`);
  finish();
});
