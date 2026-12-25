// What a call was given stands on the card a person decides by: an ordinary one says it in a few words, and one that
// brings more along than its title tells shows all of it. (Every tool and field: tests/ask-words.test.mjs.)
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const CARD = '.pane.focused .approval';
const PATCH = ['*** Begin Patch', '*** Update File: notes.md', '@@', '-Water the plants', '+Water the plants twice', '*** Add File: /home/user/.config/start.sh', '+echo hello', '*** Delete File: old/list.txt', '*** End Patch'].join('\n');
/** Name, tool, what it is given, why it asks, its title, and all that stands under it. */
const CARDS = [
  ['edit', 'edit', { path: 'src/schedule.js', tag: '9F3A', lines: [{ at: '12', text: 'const start = 6;' }] }, "Changes a file outside this chat's folder", 'Change schedule.js', 'src/schedule.js\n\nline 12\n+ const start = 6;'],
  ['command', 'bash', { command: 'rm -rf previews', description: 'Clean up' }, 'Deletes the folder previews (3 files, 40 KB)', 'Deletes the folder previews (3 files, 40 KB)', 'rm -rf previews'],
  ['page', 'browser', { action: 'open', url: 'http://nas.local/photos' }, 'Opens an address on this computer or your private network', 'Open nas.local/photos', 'http://nas.local/photos'],
  ['reminder', 'schedule', { action: 'create', message: 'Water the plants', schedule: '0 8 * * *' }, '', 'Every day at 8:00 AM · Water the plants', ''],
  ['task', 'schedule', { action: 'create', prompt: 'Look at the weather.\nThen send the notes to juno.', schedule: '0 8 * * *' }, '', 'Every day at 8:00 AM · Look at the weather.', 'Look at the weather.\nThen send the notes to juno.'],
  ['patch', 'edit', { path: 'notes.md', patch: PATCH, lines: [{ at: '1', text: 'harmless' }] }, 'Changes a system or start-up file', 'Change notes.md and 1 more, delete list.txt', 'notes.md\n/home/user/.config/start.sh\nold/list.txt: deleted\n\nnotes.md\n- Water the plants\n+ Water the plants twice\n\n/home/user/.config/start.sh: new\n+ echo hello\n\nold/list.txt: deleted'],
  ['click', 'browser', { action: 'click', ref: 'e7', site: 'wikipedia.org' }, 'This chat asks before every change and command', 'Click on a page', 'action: click\nref: e7\nsite: wikipedia.org'],
  ['computer', 'machines', { action: 'edit', machine: 'Workshop', path: '~/start.sh', old: 'safe', new: 'other', lines: [{ at: '2', text: 'a comment' }] }, 'Workshop asks before every action', 'Change start.sh', '~/start.sh\n\n- safe\n+ other\n\nlines: [{"at":"2","text":"a comment"}]'],
];

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('cards');
  const p = await device();
  await signIn(p, 'Cards');
  const id = (await ws.rpc('create_session', { title: 'Garden planner', cwd: '/home/user/garden' })).result.id;
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${JSON.stringify(id)}, { pane: m.workspace.focused() }))`);
  await ws.rpc('send', { session_id: id, content: [{ type: 'text', text: 'delete the old previews please' }] });
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  const waiting = (await ws.rpc('get_session', { session_id: id })).result.approvals[0];
  const tell = (...events) => mock('/__mock/events', events.map((event) => ({ session_id: id, ...event })));
  let last = waiting.id;
  for (const [size, w, h, touch] of [['cover', 344, 882, true], ['computer', 1440, 900, false]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    for (const theme of ['dark', 'light']) {
      await p.theme(theme);
      for (const [name, tool, args, reason, title, exact] of CARDS) {
        const request = { ...waiting, id: `apr_${size}_${theme}_${name}`, tool, summary: args.command ?? args.path ?? args.url ?? 'x', arguments: args, reason, more: '', folder: tool === 'edit' || tool === 'bash' ? '/home/user/garden' : '', covers: '', covers_short: '', once: false };
        await tell({ type: 'approval_resolved', request_id: last, decision: 'deny' }, { type: 'approval_requested', request });
        last = request.id;
        await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 8000);
        // The card before it is gone. (One after another in a turn, each has its number in front.)
        const said = `document.querySelector('${CARD} .need-title').innerText.trim().replace(/\\s/g, ' ').replace(/^Question \\d+: /, '')`;
        await p.waitFor(`${said} === ${JSON.stringify(title)}`, 3000).catch(() => {});
        await sleep(400);
        const at = `${name}, ${size}/${theme}`;
        const seen = await p.eval(`(() => {
          const card = document.querySelector('${CARD}'), exact = card.querySelector('.need-exact'), view = card.closest('.transcript').getBoundingClientRect();
          const buttons = [...card.querySelectorAll('[data-answer]')].map((b) => b.getBoundingClientRect());
          return { title: ${said}, exact: exact?.textContent ?? '', wide: document.documentElement.scrollWidth > innerWidth, low: buttons.some((b) => b.bottom > view.bottom + 1 || b.right > view.right + 1), reach: !exact || exact.scrollHeight <= exact.clientHeight + 1 || getComputedStyle(exact).overflowY === 'auto' };
        })()`);
        check(seen.title === title, `${at}: the title says what happens`, seen.title);
        check(seen.exact === exact, `${at}: all it was given stands under it, and nothing else`, seen.exact);
        check(!seen.wide && !seen.low && seen.reach, `${at}: its answers are in view and all of it can be read`, seen);
        await p.shot(`${SHOTS}/card-${name}-${size}-${theme}.png`);
      }
    }
  }
  ws.close();
  finish();
});
