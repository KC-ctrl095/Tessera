// A chat that has room for all it holds stands in its tile whole, and still: in every painted frame its first line is where
// a new chat has it, and there is nothing to scroll. Whatever comes and goes in it: helpers start over it, their list is
// opened and they finish, a permission and a question are answered, a plan folds away as its turn ends, a note comes back
// over a few closing words. What there is no room for (a card, a report on the way) takes what it needs, and gives it back
// once it is gone. Two things stay where they are all the same: a message that was given room for its answer, and what was
// pressed.
import { SHOTS, check, device, finish, mock, openLive, run, signIn, sleep, wsClient } from './cdp.mjs';

const only = process.env.ONLY?.split(','), scenes = process.env.SCENES?.split(',');
const pane = '.pane.focused', t = `document.querySelector('${pane} .transcript')`;
const wall = (phase, opts) => mock('/__mock/live-wall', { phase, ...opts });
const read = path => ['read', { path }];
const task = (n) => ({
  goal: 'Find the way to water the beds that needs the least work', criteria: [], done_criteria: [], constraints: [], decisions: [], artifacts: [], notes: [], open_questions: [],
  plan: ['Measure the beds', 'Compare the three ways', 'Count the hours each one takes in a week', 'Ask the neighbours what they use', 'Write down which one it is', 'Draw where the pipes go', 'Order what is missing', 'Put it in']
    .slice(0, n).map((text, i) => ({ text, status: ['done', 'in_progress'][i] ?? 'pending' })),
});

// Every painted frame: how far the page is from where a new chat begins, and what there is to scroll. Counted where what the
// chat holds has room in the view (`fits`), measured to its last row: what room the page keeps for itself is not looked at.
function watch(el) {
  const out = window.whole = { frames: 0, fits: 0, off: [], last: null };
  const page = el.querySelector('.transcript-inner'), began = performance.now();
  __paints(() => {
    if (out.done || !el.isConnected) return true;
    const top = page.getBoundingClientRect().top, held = page.lastElementChild.getBoundingClientRect().top - top + parseFloat(getComputedStyle(page).paddingBottom);
    const off = Math.round((top - el.getBoundingClientRect().top) * 10) / 10, more = el.scrollHeight - el.clientHeight, free = Math.round(el.clientHeight - held);
    out.last = { off, more, free };
    out.frames++;
    if (free < 0) return;
    out.fits++;
    if (Math.abs(off) > .5 || more > 1) out.off.push([Math.round(performance.now() - began), off, more, free]);
  });
}

run(async () => {
  for (const [name, w, h, touch, dpr, others] of [
    ['two tiles', 2560, 1440, false, 1, 1], ['desktop', 1440, 900, false, 1, 0], ['fold', 693, 769, true, 2.8, 0], ['cover', 344, 882, true, 2.625, 0],
    ['phone', 412, 915, true, 2.625, 0], ['tablet', 822, 1316, true, 1.5, 0], ['nine tiles', 2560, 1440, false, 1, 8],
  ]) {
    if (only && !only.includes(name)) continue;
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const peer = await wsClient('Another device'), p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Whole ${name}`);
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
    if (process.env.THEME) await p.theme(process.env.THEME);
    const show = async (id, empty = false) => {
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`__mod('lib/workspace.ts').then(m => m.paneSession(m.workspace.focused())?.info.id === '${id}' && m.paneSession(m.workspace.focused()).loaded)`);
      if (!empty) await p.waitFor(`${t}?.querySelector('.item')`);
      await p.eval('document.fonts.ready.then(() => true)');
    };
    for (let i = 0; i < others; i++) {
      const { id } = (await peer.rpc('mock_session', { title: `Bed ${i + 1}`, entries: [{ kind: 'user', text: 'How dry is it?' }, { kind: 'assistant', text: 'Dry enough for a little water.' }] })).result;
      if (i) await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { beside: true }))`);
      else await show(id);
    }
    if (others) await p.eval(`__mod('lib/workspace.ts').then(m => m.newChat({ beside: true }))`);
    let id;
    const looks = () => p.eval(`(${watch.toString()})(${t})`);
    const type = async (text) => {
      await p.eval(`document.querySelector('${pane} .composer textarea').focus()`);
      await p.type(text);
      if (touch) await p.click(`${pane} .send-btn:not(.stop)`);
      else await p.key('Enter', 'Enter', 0, 13);
    };
    const helpers = async (status, all = [0, 1, 2]) => {
      const parent = (await peer.rpc('get_session', { session_id: id })).result.info;
      for (const i of all) await mock('/__mock/chats', [{ info: { ...parent, id: `${id}_h${i}`, title: ['Drip hoses', 'A sprinkler', 'By hand'][i], kind: 'subagent', parent_id: id, status, steps: 1, task: undefined }, entries: [] }]);
    };
    const seed = async (opts) => {
      await show((await wall('seed', { id, history: 0, elapsed: 42000, ...opts })).id);
      await p.waitFor(`${t}.querySelector('.turn-fold.live')`);
      await sleep(500);
      await looks();
      await sleep(150);
    };
    const words = async (text) => {
      await wall('answer', { text });
      await p.waitFor(`${t}.textContent.includes(${JSON.stringify(text.trim().split('\n').at(-1).slice(0, 24))})`);
      await sleep(120);
    };
    const ends = async (opts) => {
      await wall('finish', opts);
      await p.waitFor(`${t}.querySelector('.turn-foot.last') && !${t}.querySelector('.turn-fold.live')`);
      await sleep(700);
    };
    const answered = async () => {
      await p.waitFor(`${t}.textContent.includes('Water.') && ${t}.querySelector('.turn-foot.last') && !${t}.querySelector('.turn-fold.live')`, 10000);
      await sleep(700);
    };
    // A short talk in a window just as high that `under` px are left under the next message of one line.
    const lower = async (under) => {
      await show(id = (await peer.rpc('mock_session', { title: 'How dry', entries: [{ kind: 'user', text: 'How dry are the beds?' }, { kind: 'assistant', text: 'Bed 1 is dry.  \nBed 2 is dry.  \nBed 3 is dry.  \nBed 4 is dry.' }] })).result.id);
      await sleep(300);
      const spare = await p.eval(`(() => { const t = ${t}, page = t.querySelector('.transcript-inner'), top = e => e.getBoundingClientRect().top;
        return t.clientHeight - (top(page.lastElementChild) - top(t)) - parseFloat(getComputedStyle(page).rowGap) - t.querySelector('.msg-user').offsetHeight; })()`);
      await p.viewport(w, Math.round(h - spare + under), touch, dpr);
      await sleep(400);
    };
    // What a scene came to: never away from its place as long as there was room, and at rest whole.
    const whole = async (what, scene, least = 20) => {
      const r = await p.eval('({ ...whole, done: undefined })');
      await p.shot(`${SHOTS}/whole-${name.replace(' ', '-')}-${scene}.png`);
      await p.eval('whole.done = true');
      check(r.fits >= least && !r.off.length && r.last.free >= 0, `${name}: ${what}: the chat stands whole in its tile, in every frame that has room for it (${r.fits} of ${r.frames})`,
        { frames: r.frames, fits: r.fits, last: r.last, count: r.off.length, off: [r.off[0], r.off[Math.floor(r.off.length / 2)], r.off.at(-1)] });
    };
    const all = {
      // Three helpers start under a question. The turn goes on, says a few words and ends, and they finish one after the other.
      // The same with the turn opened (not in the small tile, which has no room for that): what is read then is its line, and that
      // has its place under the question.
      ...Object.fromEntries([['helpers', false], ...(others < 2 ? [['opened', true]] : [])].map(([it, opened]) => [it, async (scene) => {
        await seed({ ask: 'Compare three ways to water the beds, one helper for each, and tell me which one needs the least work.', turn: [{ say: 'One helper for each of the three.', calls: [read('beds.md')] }] });
        if (opened) {
          check(await openLive(p), `${name}: the turn at work is opened`);
          await sleep(300);
        }
        await helpers('running');
        await p.waitFor(`document.querySelector('${pane} .agents-bar')`);
        await sleep(500);
        await p.shot(`${SHOTS}/whole-${name.replace(' ', '-')}-${scene}-bar.png`);
        // (Their list opens over the chat, and closes again.)
        for (const open of [true, false]) {
          await p.click(`${pane} .agents-head`);
          await p.waitFor(`!!document.querySelector('${pane} .agents-bar .helper-row') === ${open}`);
          await sleep(400);
          if (open) await p.shot(`${SHOTS}/whole-${name.replace(' ', '-')}-${scene}-list.png`);
        }
        await wall('say', { text: 'All three have begun. Each one measures the same two beds.', call: ['task', { update: [{ index: 1, status: 'done' }] }] });
        await wall('step');
        await sleep(300);
        await words('I tell you when they are back.');
        await ends();
        await p.waitFor(`document.querySelector('${pane} .agents-bar')`);
        await whole(`helpers start over it${opened ? ', opened,' : ','} and its turn ends while they work`, scene);
        await looks();
        for (const i of [0, 1, 2]) { await helpers('idle', [i]); await sleep(150); }
        await p.waitFor(`!document.querySelector('${pane} .agents-bar')`);
        await sleep(400);
        await whole(`the helpers are done${opened ? ', and it is opened' : ''}`, `${scene}-done`);
      }])),
      // The same words from the person and from a task of theirs: what it was told stands there as another kind of row.
      ...Object.fromEntries([['permission', undefined], ['scheduled', 'job:job_5e1a9c3f']].map(([it, author]) => [it, async (scene) => {
        await seed({ author, title: 'Tidy the seed box', ask: 'Look through the seed box and put away what is too old to sow.', turn: [{ say: 'I’ll look at the dates first.', calls: [read('seeds/box.md')] }] });
        await wall('approve', { command: 'mv seeds/old seeds/away', reason: 'Moves files' });
        await p.waitFor(`document.querySelector('${pane} .approval [data-answer="allow"]')`);
        await sleep(700);
        await p.click(`${pane} .approval [data-answer="allow"]`);
        await p.waitFor(`!document.querySelector('${pane} .approval')`);
        await sleep(500);
        await wall('say', { text: 'Four bags were too old. They are in the box marked “away” now.', call: ['task', { update: [{ index: 1, status: 'done' }] }] });
        await wall('step');
        await sleep(300);
        await words('That is all of it.');
        await ends();
        await whole(`a permission is answered${author ? ' in a scheduled task’s chat' : ''}, and its turn ends`, scene);
      }])),
      // Typed here: the message has its place before anything else comes.
      question: async (scene) => {
        await show((await peer.rpc('mock_session', { title: 'The tomatoes', entries: [] })).result.id, true);
        await type('Ask me a question about the tomatoes before you plan the beds.');
        await p.waitFor(`${t}?.querySelector('.msg-user')`);
        await looks();
        await p.waitFor(`document.querySelector('${pane} .chat-ask .ask-choice')`, 10000);
        await sleep(900);
        await p.shot(`${SHOTS}/whole-${name.replace(' ', '-')}-question-asked.png`);
        await p.click(`${pane} .chat-ask .ask-choice:nth-child(1)`);
        await p.waitFor(`${t}.textContent.includes('Good, I go on with that.') && ${t}.querySelector('.turn-foot.last')`, 10000);
        await sleep(700);
        await whole('a question is answered', scene);
      },
      plan: async (scene) => {
        await seed({ task: { ...task(3), updated_at: Date.now() - 2000 }, ask: 'Which way to water the beds needs the least work?', turn: [{ say: 'I’ll measure the beds first.', calls: [read('beds.md'), read('pipes.md')] }] });
        for (const text of ['Drip hoses need the least work.', '  \nThey run by themselves for a week.', '  \nThe sprinkler has to be moved every day.']) await words(text);
        await ends();
        await whole('a plan folds away as its turn ends', scene);
      },
      // With a report on the way it runs over, at rest there is room for all of it.
      report: async (scene) => {
        const lines = Math.ceil(await p.eval(`${t}.clientHeight`) / 24);
        await seed({ ask: 'Which way to water the beds needs the least work?', turn: [{ say: `Status so far:\n\n${Array.from({ length: lines }, (_, i) => `- **Bed ${i + 1}** is measured.`).join('\n')}` }, { calls: [read('beds.md')] }] });
        check((await p.eval('whole.last')).free < 0, `${name}: with a report of ${lines} lines on the way there is not enough room`, await p.eval('whole.last'));
        for (const text of ['Drip hoses need the least work.', '  \nThey run by themselves for a week.']) await words(text);
        await ends();
        await whole('a report on the way folds away as its turn ends', scene);
      },
      // At work it keeps the room of words that others took the place of. In a larger tile nobody needs that.
      ...(others > 1 ? { larger: async (scene) => {
        await seed({ ask: 'Which way to water the beds needs the least work?', turn: [{ calls: [read('beds.md')] }] });
        await wall('say', { text: 'I’ll go through the beds one by one: how long each of them is, how much sun it gets in the morning and in the afternoon, which plants stand in it and how deep their roots go, what the soil is like after a dry week, and how far the hose reaches from the barrel behind the shed. Then I do the same for the terrace, where nothing drains, and for the greenhouse, where everything dries out first. After that there is enough to compare the three ways with each other.' });
        await sleep(300);
        await wall('say', { text: 'All measured.' });
        await sleep(300);
        await p.eval(`(whole.done = true, __mod('lib/workspace.ts').then(m => m.toggleMaximize()))`);
        await sleep(400);
        await looks();
        await wall('step');
        await sleep(500);
        await whole('its tile is made larger while it works', scene);
        await p.eval(`__mod('lib/workspace.ts').then(m => m.toggleMaximize(m.workspace.maximized()))`);
        await wall('finish');
        await sleep(400);
      } } : {}),
      // Opened, its work runs over. Closed again from a little further down, the line stays where it was pressed, also when
      // something else changes its height after that.
      ...(!others ? { pressed: async (scene) => {
        const head = `${pane} .turn-fold .work-head`, y = () => p.eval(`Math.round(document.querySelector('${head}').getBoundingClientRect().top * 10) / 10`);
        await wall('seed', { id, history: 0, steps: 36, notes: 0, ask: 'Which way to water the beds needs the least work?' });
        await wall('finish', { text: 'Drip hoses need the least work.' });
        await show(id);
        await p.waitFor(`${t}.querySelector('.turn-foot.last')`);
        await sleep(300);
        const first = await y();
        await p.click(head);
        await p.waitFor(`${t}.scrollHeight > ${t}.clientHeight + 100`);
        await sleep(500);
        const box = await p.box(`${pane} .transcript`);
        await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.cx, y: box.cy, deltaX: 0, deltaY: 60 });
        await sleep(600);
        const there = await y();
        await p.click(head);
        await sleep(500);
        const closed = await y();
        await p.eval(`${t}.querySelector('.turn-foot.last').style.marginBottom = '12px'`);
        await sleep(400);
        const later = await y();
        check(first - there > 30 && Math.abs(closed - there) <= 1 && Math.abs(later - there) <= 1, `${name}: the line of a turn stays where it was pressed (${there}, ${closed}, ${later} px)`, { first, there, closed, later });
      } } : {}),
      // Sent where hardly a line would fit under it, a message goes up once, with room for its answer, and that is its place: also
      // when so few words come that the chat would have had room for them. With a little more room it stays, also when helpers start.
      ...(!others ? { edge: async (scene) => {
        await lower(touch ? 130 : 100);
        await type('Say one word for all of it.');
        await p.waitFor(`${t}.querySelectorAll('.msg-user').length === 2`);
        await sleep(250);
        await p.eval(`(() => { const t = ${t}, out = window.edge = { at: [] }; __paints(() => { const y = Math.round(([...t.querySelectorAll('.msg-user')].at(-1).getBoundingClientRect().top - t.getBoundingClientRect().top) * 10) / 10; if (Math.abs((out.at.at(-1) ?? 1e9) - y) > 1) out.at.push(y); return out.done; }); })()`);
        await answered();
        const at = await p.eval('(edge.done = true, edge.at)');
        await looks();
        await sleep(100);
        const last = await p.eval('(whole.done = true, whole.last)');
        await p.shot(`${SHOTS}/whole-${name.replace(' ', '-')}-${scene}.png`);
        check(at.length === 1 && last.off < -60 && last.free >= 0, `${name}: a message sent at the lower edge keeps its place to the end of a short answer (${at.join(', ')} px down the view)`, { at, last });
        await p.viewport(w, h, touch, dpr);
        await sleep(300);
      }, low: async (scene) => {
        await lower(205);
        await type('Say one word for all of it, slowly.');
        await p.waitFor(`${t}.querySelectorAll('.msg-user').length === 2`);
        await looks();
        await sleep(400);
        await helpers('running');
        await p.waitFor(`document.querySelector('${pane} .agents-bar')`);
        await answered();
        await whole('helpers start under a message sent low in the view', scene);
        await helpers('idle');
        await p.viewport(w, h, touch, dpr);
        await sleep(300);
      } } : {}),
    };
    for (const [what, go] of Object.entries(all)) {
      if (scenes && !scenes.includes(what)) continue;
      id = `ses_whole_${name}_${what}`.replaceAll(' ', '_');
      await go(what.replace(' ', '-'));
    }
    check(!p.errors.length, `${name}: no page errors`, p.errors.slice(0, 2));
    peer.close();
    await p.close();
  }
  finish();
});
