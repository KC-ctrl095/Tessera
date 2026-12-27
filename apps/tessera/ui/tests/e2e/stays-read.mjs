// What one reads stays where it is as the keyboard, a taller message box or a card comes and goes, and a short chat stands
// whole again once the keyboard is away. SCENES=read,keyboard,card,group picks some.
import { SHOTS, check, device, finish, mock, openLive, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused', t = `document.querySelector('${pane} .transcript')`, scenes = process.env.SCENES?.split(',');
const wall = (phase, opts) => mock('/__mock/live-wall', { phase, ...opts });
const ANSWER = `The lower bed gets water from three places at once, and the drainage was planned for one of them.

1. **Roof run-off.** The downspout on the shed's west side ends about 40 cm above the bed.
2. **The slope.** The lawn falls 6 cm per metre toward the bed.
3. **The timer.** It still runs the summer programme, whether it rained or not.`;

run(async () => {
  await mock('/__mock/reset');
  const peer = await wsClient('Another device');
  const at = async (name, w, h, touch, dpr, go) => {
    const p = await device(), size = (height) => p.viewport(w, height, touch, dpr);
    try {
      await size(h);
      await signIn(p, `Stays ${name}`);
      const show = async (id) => {
        await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
        await p.waitFor(`__mod('lib/workspace.ts').then(m => m.paneSession(m.workspace.focused())?.info.id === '${id}' && m.paneSession(m.workspace.focused()).loaded)`);
        await p.waitFor(`${t}?.querySelector('.item')`);
        await sleep(600);
      };
      const type = async (text) => {
        await p.eval(`document.querySelector('${pane} .composer textarea').focus()`);
        await p.type(text);
        if (touch) await p.click(`${pane} .send-btn:not(.stop)`);
        else await p.key('Enter', 'Enter', 0, 13);
      };
      const answered = async () => {
        await p.waitFor(`[...${t}.querySelectorAll('.msg-assistant')].at(-1).textContent.includes('Water.') && ${t}.querySelector('.turn-foot.last') && !${t}.querySelector('.turn-fold.live')`, 10000);
        await sleep(700);
      };
      /** How far the page is from where a new chat begins, what there is to scroll, what is free under its last row if all of it stood in the view. */
      const place = () => p.eval(`(() => { const t = ${t}, page = t.querySelector('.transcript-inner'), top = page.getBoundingClientRect().top;
        const held = page.lastElementChild.getBoundingClientRect().top - top + parseFloat(getComputedStyle(page).paddingBottom);
        return { off: Math.round((top - t.getBoundingClientRect().top) * 10) / 10, more: t.scrollHeight - t.clientHeight, free: Math.round(t.clientHeight - held), reading: t.hasAttribute('data-reading') }; })()`);
      const wheel = async (dy) => {
        const box = await p.eval(`(() => { const r = ${t}.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
        await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box[0], y: box[1], deltaX: 0, deltaY: dy });
        await sleep(700);
      };
      await go({ p, show, type, answered, place, wheel, size });
      check(!p.errors.length, `${name}: no page errors`, p.errors.slice(0, 2));
    } finally {
      await p.close();
    }
  };
  const has = (scene) => !scenes || scenes.includes(scene);
  const whole = (r) => r.free >= 0 && Math.abs(r.off) <= .5 && r.more <= 1;

  // 1. The last answer is short and has room under it. One goes up a little, and the keyboard (or a taller message box) comes and goes.
  if (has('read')) for (const [name, w, h, touch, dpr] of [['phone', 412, 915, true, 2.625], ['cover', 344, 882, true, 2.625], ['desktop', 1440, 900, false, 1]]) await at(name, w, h, touch, dpr, async ({ p, show, type, answered, place, wheel, size }) => {
    const { session } = await mock('/__mock/draw-chat', { title: 'Garden', turns: Array.from({ length: 8 }, (_, i) => ({ q: `Why does the lower bed stay wet, part ${i + 1}?`, answer: ANSWER })) });
    await show(session.id);
    await type('Say one word for all of it.');
    await answered();
    await wheel(-60);
    const y = () => p.eval(`Math.round([...${t}.querySelectorAll('.msg-assistant')].at(-1).getBoundingClientRect().top - ${t}.getBoundingClientRect().top)`);
    const from = await place(), ys = [await y()];
    check(from.reading && from.free - from.off > 60, `${name}: the answer is read, with room under it`, from);
    for (let i = 0; i < 2; i++) {
      if (touch) {
        await size(h - 330);
        await sleep(500);
        await size(h);
      } else {
        await p.eval(`document.querySelector('${pane} .composer textarea').focus()`);
        await p.type('One line\nand another\nand a third');
        await sleep(400);
        await p.eval(`(() => { document.querySelector('${pane} .composer textarea').select(); document.execCommand('delete'); })()`);
      }
      await sleep(600);
      ys.push(await y());
    }
    await p.shot(`${SHOTS}/stays-read-read-${name}.png`);
    check(ys.every((v) => Math.abs(v - ys[0]) <= 1), `${name}: ${touch ? 'the keyboard comes and goes' : 'three lines are typed and taken away again'}, twice: the answer stays where it is read`, { ys, now: await place() });
  });

  // 2. A short chat, a message sent with the keyboard up. The keyboard goes: there is room for all of it.
  if (has('keyboard')) for (const [name, w, h] of [['phone', 412, 915], ['cover', 344, 882]]) await at(name, w, h, true, 2.625, async ({ p, show, type, answered, place, size }) => {
    const { id } = (await peer.rpc('mock_session', { title: 'How dry', entries: [{ kind: 'user', text: 'How dry are the beds?' }, { kind: 'assistant', text: 'Bed 1 is dry.  \nBed 2 is dry.  \nBed 3 is dry.  \nBed 4 is dry.' }] })).result;
    await show(id);
    await size(h - 330);
    await sleep(500);
    await type('Say one word for all of it.');
    await answered();
    const up = await place();
    await size(h);
    await sleep(600);
    const r = await place();
    await p.shot(`${SHOTS}/stays-read-keyboard-${name}.png`);
    check(whole(r), `${name}: sent with the keyboard up, which goes after the answer: the chat stands whole`, { up, r });
  });

  // 3. A short chat, the turn at work is open and read. A permission comes, below the view; one goes down to it and allows it.
  if (has('card')) await at('desktop', 1000, 900, false, 1, async ({ p, show, place, wheel, size }) => {
    const id = 'ses_stays_card';
    await wall('seed', { id, history: 0, elapsed: 42000, ask: 'Look through the seed box and put away what is too old to sow.', turn: [{ say: 'I’ll look at the dates first.', calls: [['read', { path: 'seeds/box.md' }]] }] });
    await show(id);
    check(await openLive(p), 'the turn at work is opened');
    await sleep(500);
    // (As high that 60 px are left: too few for the card.)
    await size(900 - (await place()).free + 60);
    await sleep(500);
    const read = await place();
    await wall('approve', { command: 'mv seeds/old seeds/away', reason: 'Moves files' });
    await p.waitFor(`document.querySelector('${pane} .approval [data-answer="allow"]')`);
    await sleep(700);
    const asked = await place();
    check(read.reading && asked.free < 0, 'it is read, and the card runs over the view', { read, asked });
    await wheel(1500);
    await p.click(`${pane} .approval [data-answer="allow"]`);
    await p.waitFor(`!document.querySelector('${pane} .approval')`);
    await sleep(600);
    const r = await place();
    await p.shot(`${SHOTS}/stays-read-card.png`);
    check(whole(r), 'the card is answered: the chat stands whole again', r);
    await wall('finish', { text: 'That is all of it.' });
  });

  // 4. A room: the group of steps begins with a thought.
  if (has('group')) await at('room', 1440, 900, false, 1, async ({ p, show }) => {
    const { info: room, entries: had } = (await peer.rpc('get_session', { session_id: 'ses_4b7d2e9a0c15' })).result;
    const id = 'ses_stays_room', now = Date.now() - 60000, asked = had.find((e) => e.kind === 'user'), said = had.find((e) => e.kind === 'assistant');
    const read = (n) => ({ type: 'tool_call', id: `call_bed${n}`, name: 'read', arguments: { path: `beds/${n}.md` } });
    const result = (n, seq) => ({ kind: 'tool_result', seq, ts: now + seq * 1000, call_id: `call_bed${n}`, tool: 'read', content: [{ type: 'text', text: `Bed ${n} is measured.` }], is_error: false });
    const entries = [
      { ...asked, seq: 1, ts: now, content: [{ type: 'text', text: 'Look at both beds' }] },
      { ...said, seq: 2, ts: now + 2000, stop: 'tool_use', content: [{ type: 'thinking', text: 'First the one bed, then the other.\n\nThe long rest of what was thought about them.' }, read(1), read(2)] },
      result(1, 3), result(2, 4),
      { ...said, seq: 5, ts: now + 5000, stop: 'stop', content: [{ type: 'text', text: 'Both beds are measured.' }] },
    ];
    await mock('/__mock/chats', [{ info: { ...room, id, title: 'Two beds', last_seq: 5 }, entries }]);
    await show(id);
    const head = `${pane} .steps .steps-head`, thought = `${pane} .steps .timeline .thinking-head`;
    const open = (sel) => p.eval(`document.querySelector('${sel}')?.getAttribute('aria-expanded') ?? null`);
    await p.click(head);
    await sleep(400);
    const first = [await open(head), await open(thought)];
    await p.shot(`${SHOTS}/stays-read-group.png`);
    check(first[0] === 'true' && first[1] === 'false', 'one press on the group of steps: the thought in it is still one line', first);
    if (first[1] === 'false') await p.click(thought);
    await p.click(thought);
    await sleep(300);
    await show('ses_4b7d2e9a0c15');
    await show(id);
    check(await open(head) === 'true', 'the thought is closed again, one comes back from another chat: the group is open as it was left', await open(head));
  });

  peer.close();
  finish();
});
