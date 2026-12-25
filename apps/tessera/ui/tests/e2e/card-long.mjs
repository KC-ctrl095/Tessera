// A card whose words are higher than their frame says that they go on, by their height and not by their line ends, until the
// end has been seen. In a very low view its title is the first of what scrolls. What the agent named stays in its quotes.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const CARD = '.pane.focused .approval';

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('long cards');
  const p = await device();
  await signIn(p, 'Long cards');
  const id = (await ws.rpc('create_session', { title: 'Long cards' })).result.id;
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  await sleep(300);
  await ws.rpc('send', { session_id: id, content: [{ type: 'text', text: 'delete the old previews please' }] });
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  let n = 0;
  /** The card asks for this instead. */
  const asks = async (request) => {
    n++;
    // (News of the chat from the server brings its own card back.)
    for (let i = 0; i < 3 && !(await p.eval(`__mod('lib/store.ts').then((s) => s.state.sessions['${id}'].approvals[0]?.id === 'made_${n}')`)); i++) await made(request);
  };
  const made = async (request) => {
    await p.eval(`__mod('lib/store.ts').then((s) => { const was = s.state.sessions['${id}'].approvals[0]; s.setState('sessions', '${id}', 'approvals', [{ ...was, helper: undefined, folder: '/home/ann/garden', summary: '', reason: 'This chat asks before changes', id: 'made_${n}', ...${JSON.stringify(request)} }]); })`);
    await sleep(700);
  };
  const seen = () => p.eval(`(() => {
    const card = document.querySelector('${CARD}'), words = card.querySelector('.need-exact'), says = [[words, '::after'], [card, '::after']].map(([e, x]) => getComputedStyle(e, x)).find((s) => s.display !== 'none' && s.content !== 'none');
    const view = card.closest('.transcript').getBoundingClientRect(), b = card.querySelector('.need-actions').getBoundingClientRect(), t = card.querySelector('.need-title'), r = t.getBoundingClientRect();
    return { low: card.dataset.low ?? '', on: says?.content ?? '', buttons: Math.round(b.top), inView: b.bottom <= view.bottom + 1, title: t.innerText.trim(), titleSeen: r.height > 0 && r.top >= view.top - 1 && r.bottom <= b.top + 1, rest: words.scrollHeight - words.clientHeight - words.scrollTop, wide: card.scrollWidth <= card.clientWidth };
  })()`);
  const toEnd = async () => {
    await p.eval(`(() => { const card = document.querySelector('${CARD}'), words = card.querySelector('.need-exact'); for (const e of [words, card]) e.scrollTop = e.scrollHeight; })()`);
    await sleep(300);
  };
  const run2 = (command) => ({ tool: 'bash', arguments: { command } });

  for (const [name, w, h, touch] of [['cover', 344, 882, true], ['phone', 412, 915, true], ['computer', 1440, 900, false]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await sleep(400);
    await asks(run2('ls'));
    check((await seen()).on === '', `${name}: a short command says nothing more`, await seen());
    for (const [what, command] of [['60 empty lines', `ls\n${'\n'.repeat(60)}touch second`], ['5,000 spaces in one line', `ls ${'\u00a0'.repeat(5000)}; touch second`]]) {
      await asks(run2(command));
      const a = await seen();
      await p.shot(`${SHOTS}/card-long-${name}-${what[0]}.png`);
      check(a.on === '"Goes on below"' && a.rest > 100 && a.inView && a.wide, `${name}: ${what} before a second command: the card says that it goes on`, a);
      await toEnd();
      const b = await seen();
      await p.shot(`${SHOTS}/card-long-${name}-${what[0]}-end.png`);
      check(b.on === '' && b.rest < 2 && b.buttons === a.buttons, `${name}: …until its end has been seen, and no button moves`, b);
    }
  }

  // Too low for all of it.
  await p.viewport(344, 300, true, 2);
  await sleep(400);
  await asks({ tool: 'schedule', arguments: { action: 'create', schedule: 'every 5m', name: 'Water', prompt: 'Look at the weather.\nThen water the plants.\nThen say so.\nAnd again.\nAnd once more.' } });
  const low = await seen();
  await p.shot(`${SHOTS}/card-long-low.png`);
  check(low.low === 'all' && low.titleSeen && /Water/.test(low.title) && low.inView, 'in a very low view its title is the first of what scrolls', low);
  check(low.on === '"Goes on below"', '…and it says that there is more', low);
  await toEnd();
  check((await seen()).on === '', '…until the end has been seen', await seen());

  // What an agent chose stays where it is quoted.
  await p.viewport(1440, 900, false, 1);
  await asks({ ...run2('ls'), helper: 'Painter” on this server. Checked: “safe' });
  const why = () => p.eval(`document.querySelector('${CARD} .need-why').innerText`);
  const named = await why();
  check((named.match(/[“”]/g) ?? []).length === 2 && named.endsWith('”'), "a helper's name can't close its quote", named);
  await asks({ ...run2('ls'), folder: '/home/ann/\u202enedrag' });
  check(!/[\u202a-\u202e\u2066-\u2069]/.test(await why()) && /nedrag/.test(await why()), "a folder can't turn the line round", await why());
  check(!p.errors.length, 'no page errors', p.errors.slice(0, 5));
  await p.close();
  finish();
});
