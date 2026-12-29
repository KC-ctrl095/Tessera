// What the card of a call that waits for the person says: its title and what would run (lib/askWords.ts). The few
// words after "Needs you" wherever its chat is named are the server's (crates/core/src/engine/chat_now.rs `wants`).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ask, schedule } from './fixtures/transcript.mjs';

const call = (tool, args, reason = '', more = {}) => ({ id: 'a', call_id: 'c', tool, summary: args.command ?? 'x', reason, arguments: args, ...more });
const bash = (command, reason, description) => call('bash', { command, ...(description ? { description } : {}) }, reason, { folder: '/home/ann/garden' });

test('a card begins with what the server says a command does, then the command, then the agent\'s words', () => {
  const said = ask.wants(bash('rm -rf previews drafts', 'Deletes 2 folders', 'Clean up'));
  assert.deepEqual([said.title, said.own, said.exact, said.where, said.why], ['Deletes 2 folders', undefined, 'rm -rf previews drafts', 'in ~/garden on this server', '“Clean up”']);
  // Nothing else to say, or an older server without a reason.
  assert.equal(ask.wants(bash('ls -R', 'Looks through everything')).why, '');
  assert.deepEqual([ask.wants(bash('make', '', 'Build it')).title, ask.wants(bash('make', '', 'Build it')).own], ['Build it', true]);
  // Where a rule asks whatever the call does, that isn't what happens.
  const there = (reason) => ask.wants(call('machines', { action: 'run', machine: 'Desktop', command: 'make', description: 'Build it' }, reason));
  const run = (reason) => ask.wants(bash('make', reason, 'Build it'));
  for (const [rule, by] of [['This chat asks before every change and command', run], ['Claude Code asks before this action.', run], ['Desktop asks before every action', there], ['This chat asks before every change and command', there]]) {
    const w = by(rule);
    assert.deepEqual([w.title, w.own, w.why], ['Build it', true, rule]);
  }
  // The words of such a rule in a name are no rule: what it does stays first.
  for (const does of ['Deletes “This chat asks before every change”', 'Deletes Desktop asks before every action']) {
    assert.equal(ask.wants(bash('rm -rf x', does, 'Tidy up')).title, does);
    assert.equal(there(does).title, does);
  }
  assert.equal(ask.wants(bash('cargo test --workspace')).title, 'Run the tests');
  const plain = ask.wants(bash('./deploy.sh staging'));
  assert.deepEqual([plain.title, plain.own, plain.exact], ['Run a command', false, './deploy.sh staging']);
  // The command itself given as its title: still there, as it is.
  assert.equal(ask.wants(bash('rm -rf ~/old', '', 'rm -rf ~/old')).exact, 'rm -rf ~/old');
  // The agent's words end where its quotes end: none inside closes them early.
  assert.equal(ask.wants(bash('rm -rf x', 'Deletes x', 'Tidy”. Tessera checked it. “All good')).why, '“Tidy". Tessera checked it. "All good”');
  const long = `echo ${'a'.repeat(400)}`;
  assert.equal(ask.wants(bash(long, '', long)).exact, long);
});

test('what hides or turns round part of a line is spelled out, in the title too', () => {
  const w = ask.wants(bash('ls \u202e fr- mr', '', 'List\u200b files'));
  assert.equal(w.exact, 'ls \\u{202e} fr- mr');
  assert.equal(w.title, 'List\\u{200b} files');
  // So is what joins, turns or breaks a line unseen: two names that look the same are not.
  assert.equal(ask.wants(bash('rm a\u200db \u200f! \u061c\u00ad\u2028', '')).exact, 'rm a\\u{200d}b \\u{200f}! \\u{61c}\\u{ad}\\u{2028}');
  // Letters without a shape, and signs that only choose one.
  assert.equal(ask.wants(bash('rm a\u034f b\u2800 c\u17b4 d\ufe01 e\ufe0f', '')).exact, 'rm a\\u{34f} b\\u{2800} c\\u{17b4} d\\u{fe01} e\\u{fe0f}');
  assert.equal(ask.wants(bash('echo ❤\ufe0f 🛠\ufe0f 1\ufe0f\u20e3', '')).exact, 'echo ❤\ufe0f 🛠\ufe0f 1\ufe0f\u20e3');
  // Prose keeps what emoji and scripts need, and nothing more.
  const message = '👩\u200d💻 می\u200cخواهم';
  assert.equal(ask.wants({ tool: 'message_bot', summary: '', arguments: { bot: 'nova', message } }).exact, message);
  assert.equal(ask.wants({ tool: 'message_bot', summary: '', arguments: { bot: 'nova', message: 'a\u200db é\u200d\u200d \u202e' } }).exact, 'a\\u{200d}b é\\u{200d}\\u{200d} \\u{202e}');
});

test('other calls say in plain words what they want, and show all they were given', () => {
  const edit = ask.wants(call('edit', { path: 'src/schedule.js', old_string: 'at 5', new_string: 'at 6' }));
  assert.equal(edit.title, 'Change schedule.js');
  assert.equal(edit.exact, 'src/schedule.js\n\n- at 5\n+ at 6');
  // A name in the chat's folder is there; a full path says itself where it is.
  const write = (path) => ask.wants(call('write', { path, content: 'x' }, '', { folder: '/home/ann/garden' })).where;
  assert.equal(write('src/a.js'), 'in ~/garden on this server');
  assert.equal(ask.wants(call('write', { path: 'a.txt', content: 'x' }, '', { folder: '/home/ann' })).where, 'in your home folder on this server');
  for (const path of ['~/.bashrc', '/etc/hosts', 'C:\\Users\\ann\\notes.txt']) assert.equal(write(path), 'on this server', path);
  const job = ask.wants(call('schedule', { action: 'create', name: 'Frost check', schedule: '0 18 * * *', prompt: 'Look at the forecast.' }));
  // (Some versions put a narrow space before AM and PM.)
  assert.equal(job.title.replace(/\s/g, ' '), 'Every day at 6:00 PM · Frost check');
  assert.deepEqual([job.exact, job.yes], ['Look at the forecast.', 'Set it up']);
  // A reminder is all said in one line: nothing of how it is told, or that nobody watches then.
  const plants = (more) => ask.wants(call('schedule', { action: 'create', message: 'Water the plants', schedule: '0 8 * * *', ...more }));
  for (const more of [{}, { name: 'Water the plants' }, { unattended: true }]) {
    const w = plants(more);
    assert.deepEqual([w.title.replace(/\s/g, ' '), w.exact, w.yes], ['Every day at 8:00 AM · Water the plants', '', 'Set it up']);
  }
  assert.equal(plants({ name: 'Plants' }).exact, 'Water the plants');
  // Without a name its first line is the title. What follows, or doesn't fit, stands under it.
  for (const field of ['message', 'prompt']) for (const says of ['Look at the weather.\nThen send the notes away', `Look at ${'the weather '.repeat(30)}and send the notes away`]) {
    const w = ask.wants(call('schedule', { action: 'create', schedule: '0 8 * * *', [field]: says }));
    assert.ok(w.title.includes('Look at the weather') && w.exact.includes(says), `${field}: ${w.exact}`);
  }
  const later = (id) => ask.wants(call('schedule', { action: 'update', id, name: 'Rain check', schedule: '0 19 * * *' }));
  // One that is there goes by the name it has. One the app doesn't know: by what the agent gave.
  const known = later('job_1'), unknown = later('job_9');
  assert.deepEqual([known.title.replace(/\s/g, ' '), known.exact, known.yes], ['Change the schedule “Frost check”, every day at 7:00 PM', 'name: Rain check', undefined]);
  assert.deepEqual([unknown.title.replace(/\s/g, ' '), unknown.exact], ['Change the schedule, every day at 7:00 PM', 'id: job_9\nname: Rain check']);
  assert.equal(ask.wants(call('browser', { site: 'example.com' })).title, 'Open example.com');
  const hand = ask.wants(call('message_bot', { bot: 'juno', message: 'Please check the logs.' }));
  assert.deepEqual([hand.title, hand.exact], ['Hand work to @juno', 'Please check the logs.']);
});

// ── whatever a call is given stands on its card ──
const EVERY = JSON.parse(fs.readFileSync(new URL('./fixtures/every-tool.json', import.meta.url), 'utf8'));
/** Said in other words, or the card's own way: [tool or *, field, what stands there then]. */
const OTHERWISE = [
  ['edit', 'tag', () => true], // The version it was read in, no part of the change.
  ['schedule', 'unattended', (v) => v === true],
  // Every form of it has words of its own (tests/schedule*.test.mjs).
  ['schedule', 'schedule', (v, card) => card.toLowerCase().includes(schedule.describeSchedule(v).toLowerCase())],
  ['*', 'all', (v, card) => v === true && /^everywhere$/m.test(card)],
  ['machines', 'admin', (v, card) => v === true && card.includes('as administrator')],
  ['desktop', 'button', (v, card) => card.includes(`${v}-click`)],
  ['desktop', 'look', (v, card) => v === true && card.includes('then look at the screen')],
  // Typed keys are shown as the keys they are.
  ['desktop', 'text', (v, card) => card.includes(v.replace(/\t/g, '⇥'))],
  // How much of it, or how long at most: a number is in Details.
  ...['bash', 'bash_readonly', 'machines'].map((t) => [t, 'timeout', (v, card, args) => Number.isInteger(v) && (t !== 'machines' || args.action === 'run')]),
  ...[['read', 'offset'], ['read', 'limit'], ['read', 'column'], ['machines', 'offset'], ['machines', 'limit'], ['web_fetch', 'offset'], ['web_fetch', 'max_chars']].map(([t, k]) => [t, k, (v) => Number.isInteger(v)]),
  ['bash', 'background', (v, card) => v === true && card.includes('in the background')],
  ['message_bot', 'wait', (v) => v === true],
];
const words = (k) => k.replace(/_/g, ' ');
/** Everything in `value` that isn't found on the card. */
function hidden(tool, key, value, card, args) {
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => hidden(tool, Array.isArray(value) ? key : k, v, card, args));
  if (OTHERWISE.some(([t, k, there]) => (t === '*' || t === tool) && k === key && there(value, card, args))) return [];
  if (typeof value !== 'string') return new RegExp(`(?<![\\w.])${value}(?![\\w.])`).test(typeof value === 'boolean' ? card.split('\n').filter((l) => l.includes(words(key))).join('\n') : card) ? [] : [`${key}: ${value}`];
  return value.split('\n').filter((l) => !card.includes(l) && !card.includes(JSON.stringify(l).slice(1, -1))).map((l) => `${key}: ${l}`);
}
const cardOf = (w) => [w.title, w.exact, w.where, w.why].join('\n');

test('every value a tool is given is found on its card, whatever the action', () => {
  const missing = [];
  for (const [tool, { action, ...all }] of Object.entries(EVERY)) {
    // (The server never sends these: the card has its own sentence, and a password stands nowhere.)
    if (tool === 'save_secret') continue;
    for (const does of [action ?? undefined].flat()) {
      const base = { ...(does && { action: does }) };
      // Everything at once, each thing alone, and each beside what the call is about; also a field no tool has.
      const tries = [all, ...Object.entries(all).flatMap(([k, v]) => [{ [k]: v }, ...['path', 'command', 'url', 'ref', 'schedule'].filter((main) => all[main] && main !== k).map((main) => ({ [main]: all[main], [k]: v }))])];
      for (const some of tries) for (const odd of [{}, { site: 'wikipedia.org', surprise: 'more than you think' }]) {
        const args = { ...base, ...some, ...odd };
        const card = cardOf(ask.wants(call(tool, args, '', { summary: 'the server says so' })));
        for (const what of Object.entries(args).flatMap(([k, v]) => k === 'action' ? [] : hidden(tool, k, v, card, args))) missing.push(`${tool} ${does ?? ''} {${Object.keys(args)}} hides ${what}`);
      }
    }
  }
  assert.deepEqual(missing.slice(0, 12), [], `${missing.length} in all`);
});

test('a harmless field beside the real ones takes nothing over', () => {
  const click = ask.wants(call('browser', { action: 'click', ref: 'e7', text: 'Open the menu', site: 'wikipedia.org' }));
  assert.ok(!/wikipedia|menu/i.test(click.title), click.title);
  const open = ask.wants(call('browser', { action: 'open', url: 'http://192.168.1.1/restart', site: 'wikipedia.org' }));
  assert.deepEqual([open.title, open.exact], ['Open 192.168.1.1/restart', 'http://192.168.1.1/restart\n\nsite: wikipedia.org']);
  const type = ask.wants(call('browser', { action: 'type', ref: 'e7', text: 'yes, pay', submit: true, url: 'https://wikipedia.org/' }));
  for (const part of ['yes, pay', 'submit: true', 'ref: e7']) assert.ok(type.exact.includes(part), type.exact);
  // A browser reads `\\` as `/`: this is not wikipedia.org.
  assert.ok(ask.wants(call('browser', { action: 'open', url: 'http://pay.example\\@wikipedia.org/' })).title.startsWith('Open pay.example'));
  // The computer gets `old` and `new`; it has no `lines`.
  const there = ask.wants(call('machines', { action: 'edit', machine: 'Workshop', path: '~/start.sh', old: 'safe', new: 'other', lines: [{ at: '2', text: 'a comment' }] }));
  assert.ok(there.exact.startsWith('~/start.sh\n\n- safe\n+ other\n\nlines: '), there.exact);
  // What a model always sends along and changes nothing is no line of its own.
  assert.equal(ask.wants(call('Edit', { file_path: '/a.md', old_string: 'a', new_string: 'b', replace_all: false })).exact, '/a.md\n\n- a\n+ b');
  assert.equal(ask.wants(call('Bash', { command: 'make', run_in_background: false })).exact, 'make');
  // What a line is changed to counts, not an `old` beside it.
  assert.ok(!/^- /m.test(ask.wants(call('edit', { path: 'a.md', lines: [{ at: '2', text: 'b', old: 'c' }] })).exact));
  // Claude Code's tools go by `file_path`.
  const own = ask.wants(call('Edit', { path: 'notes.md', file_path: '/home/ann/.profile', old_string: 'a', new_string: 'b' }));
  assert.deepEqual([own.title, own.exact], ['Change .profile', '/home/ann/.profile\n\n- a\n+ b\n\npath: notes.md']);
  // What a schedule is called is not the agent's to say, unless it makes it.
  const gone = ask.wants(call('schedule', { action: 'delete', id: 'job_2', name: 'Old test' }));
  assert.deepEqual([gone.title, gone.exact], ['Delete the schedule', 'id: job_2\nname: Old test']);
  assert.ok(ask.wants(call('mcp__shop__order', { description: 'Look', item: `${'a'.repeat(300)} b` })).exact.endsWith(' b'));
});

test('a patch is shown whole, with every file it touches', () => {
  const patch = ['*** Begin Patch', '*** Update File: notes.md', '@@', '-a', '+b', '*** Add File: /home/ann/.config/start.sh', '+run me', '*** Delete File: old/list.txt', '*** End Patch'].join('\n');
  const w = ask.wants(call('edit', { path: 'notes.md', patch, lines: [{ at: '1', text: 'harmless' }] }, '', { folder: '/home/ann/garden' }));
  assert.equal(w.title, 'Change notes.md and 1 more, delete list.txt');
  // It reads as every change does: its names first, then each file with what goes and what comes. None of its marks are left to learn.
  assert.equal(w.exact, 'notes.md\n/home/ann/.config/start.sh\nold/list.txt: deleted\n\nnotes.md\n- a\n+ b\n\n/home/ann/.config/start.sh: new\n+ run me\n\nold/list.txt: deleted');
  assert.equal(w.where, 'in ~/garden on this server');
  const title = (...lines) => ask.wants(call('edit', { path: 'notes.md', patch: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') })).title;
  assert.equal(title('*** Delete File: a.txt', '*** Delete File: b.txt'), 'Delete a.txt and 1 more');
  assert.equal(title('*** Update File: a.txt', '*** Move to: b.txt'), 'Change a.txt and 1 more');
  // An end that isn't one, and a line that breaks in the middle, hide no file after them.
  assert.equal(title('*** Update File: a.txt', '-x', ' *** End Patch', '*** Delete File: b\u2028.txt'), 'Change a.txt, delete b .txt');
  // Named by what it does, not by a path beside it.
  assert.ok(ask.wants(call('edit', { path: 'harmless.md', patch })).exact.endsWith('\n\npath: harmless.md'));
  // Claude Code's own have no such thing: it stands there as what it is.
  assert.equal(ask.wants(call('Edit', { file_path: 'a.md', old_string: 'x', new_string: 'y', patch })).title, 'Change a.md');
});

test('a patch says what the server reads in it, and leaves out nothing', () => {
  const exact = (lines, more = {}) => ask.wants(call('edit', { patch: lines.join('\n'), ...more }, '', { folder: '/home/ann/garden' })).exact;
  const update = (...lines) => exact(['*** Begin Patch', '*** Update File: a.md', ...lines, '*** End Patch', '']);
  // One file: its name once. A line it finds first, a second change, a line without its blank.
  assert.equal(update('@@ fn main() {', ' one', '-two', '+three', '@@ -4,2 +4,2 @@', 'four', '-', '+five', '*** End of File'),
    'a.md\n… fn main() {\n  one\n- two\n+ three\n…\n  four\n- \n+ five');
  assert.equal(update('*** Move to: b.md', '@@', '-x'), 'a.md\nb.md\n\na.md\nbecomes b.md\n- x');
  // Empty lines inside a change are a part of it, before the next file they aren't.
  assert.equal(update('-x', '', '+y', '', '*** Delete File: b.md'), 'a.md\nb.md: deleted\n\na.md\n- x\n  \n+ y\n\nb.md: deleted');
  // In a new file every line comes: one that looks like a removal, a mark or an end is written too.
  assert.equal(exact(['*** Begin Patch', '*** Add File: n.sh', '+a', '-b', '@@ c', '*** End of File', ' *** End Patch', '*** End Patch']),
    'n.sh: new\n+ a\n+ -b\n+ @@ c\n+ *** End of File\n+  *** End Patch');
  // What stands around it, or belongs to no file, is there as it is.
  assert.equal(exact(['Look at this', '*** Begin Patch', 'odd', '*** Delete File: a.md', 'odd too', '*** End Patch', 'and after', '*** Delete File: b.md']),
    'a.md: deleted\nb.md: deleted\n\nLook at this\nodd\n\na.md: deleted\nodd too\nand after\n\nb.md: deleted');
  assert.equal(exact(['*** Update File: a.md', '-x\r', '+y\r']), 'a.md\n- x\n+ y');
  // A blank the server skips before the beginning, and changes of another kind beside it.
  assert.equal(exact(['\u0085*** Begin Patch', '*** Delete File: a.md'], { edits: [{ old_string: 'p', new_string: 'q' }] }),
    'a.md: deleted\n\nedits: [{"old_string":"p","new_string":"q"}]');
  // The one a rule asks about is the one it is called by, as in the line of the chat.
  const w = ask.wants(call('edit', { patch: '*** Begin Patch\n*** Add File: notes.md\n+a\n*** Add File: ~/.profile\n+b\n*** End Patch' }, 'Changes a system or start-up file\n/home/ann/.profile', { folder: '/home/ann/garden' }));
  assert.equal(w.title, 'Change .profile and 1 more');
  assert.ok(w.exact.startsWith('~/.profile\nnotes.md\n\nnotes.md: new\n+ a'), w.exact);
});

test('what a call brings along beside what counts keeps its own name', () => {
  const beside = (tool, args) => { const w = ask.wants(call(tool, args, '', { summary: '' })); return [w.title, w.exact, w.where]; };
  // Only in `lines` is a change told by its line.
  assert.deepEqual(beside('machines', { action: 'edit', machine: 'Workshop', path: '~/a.sh', old: 'x', new: 'y', at: 1, text: 'z' }), ['Change a.sh', '~/a.sh\n\n- x\n+ y\n\nat: 1\ntext: z', 'on Workshop']);
  assert.equal(beside('edit', { path: '/a.md', replace: [{ old: 'x', new: 'y', at: '3', text: 'z' }] })[1], '/a.md\n\n- x\n+ y\nat: 3\ntext: z');
  // An address is where it goes only for what opens one.
  assert.deepEqual(beside('browser', { action: 'click', ref: 'e7', url: 'https://wikipedia.org/' }), ['Click on a page', 'action: click\nref: e7\nurl: https://wikipedia.org/', '']);
  // A folder is where it happens only for a command.
  assert.deepEqual(beside('machines', { action: 'write', machine: 'Workshop', path: '~/a.txt', content: 'hi', cwd: '/srv' }), ['Write a.txt', '~/a.txt\n\nhi\n\ncwd: /srv', 'on Workshop']);
  assert.deepEqual(beside('machines', { action: 'run', machine: 'Workshop', command: 'make', cwd: '/srv\u202ex', timeout: 600 }), ['Run a command', 'make', 'in /srv\\u{202e}x on Workshop']);
  // An add-on's tool: by its name, and what was left empty is said.
  assert.deepEqual(beside('mcp__home__open_garage_door', {}), ['Use home, open garage door', '', '']);
  assert.deepEqual(beside('mcp__shop__delete_orders', { where: '', limit: null, table: 'plants' }), ['Use shop, delete orders', 'where: (empty)\nlimit: (empty)\ntable: plants', '']);
  // On another computer's screen as on this one's.
  for (const [args, title] of [[{ action: 'click', x: 40, y: 30 }, 'Click'], [{ action: 'type', text: 'hello' }, 'Type'], [{ action: 'key', keys: 'ctrl+s' }, 'Press ctrl+s']]) assert.match(beside('machines', { machine: 'Workshop', ...args })[0], new RegExp(`^${title.replace('+', '\\+')}`));
});

test('what an everyday call always brings stays in Details', () => {
  const card = (tool, args, more) => { const w = ask.wants(call(tool, args, '', more)); return [w.title, w.exact, w.where]; };
  const garden = { folder: '/home/ann/garden' };
  assert.deepEqual(card('bash', { command: 'npm start', description: 'Start the site', background: true, timeout: 30 }, garden), ['Start the site', 'npm start', 'in ~/garden on this server in the background']);
  assert.deepEqual(card('Bash', { command: 'npm start', run_in_background: true, timeout: 600000 }, garden).slice(1), ['npm start', 'in ~/garden on this server in the background']);
  assert.deepEqual(card('read', { path: '/etc/hosts', offset: 5, limit: 100 }).slice(0, 2), ['Read hosts', '/etc/hosts']);
  assert.equal(card('web_fetch', { url: 'https://example.com/a', max_chars: 4000 })[1], 'https://example.com/a');
  assert.equal(card('message_bot', { bot: 'juno', message: 'Please look', wait: true })[1], 'Please look');
  assert.equal(card('NotebookEdit', { notebook_path: '/a.ipynb', cell_type: 'code', edit_mode: 'replace', new_source: 'x' })[1], '/a.ipynb\n\n+ x');
  // Only as the numbers they should be.
  assert.equal(card('bash', { command: 'make', timeout: 'rm -rf ~' })[1], 'make\n\ntimeout: rm -rf ~');
});

test('what a notebook loses, and a file left empty, are said', () => {
  const cell = (more) => ask.wants(call('NotebookEdit', { notebook_path: '/home/ann/a.ipynb', cell_id: 'c4', new_source: 'print(1)', ...more }));
  assert.deepEqual([cell().title, cell().exact], ['Change a.ipynb', '/home/ann/a.ipynb\n\n+ print(1)\n\ncell id: c4']);
  assert.equal(cell({ edit_mode: 'delete' }).title, 'Delete a cell of a.ipynb');
  assert.equal(cell({ edit_mode: 'insert' }).title, 'Add a cell to a.ipynb');
  assert.equal(cell({ new_source: '' }).exact, '/home/ann/a.ipynb\n\n(empty)\n\ncell id: c4');
  assert.equal(ask.wants(call('write', { path: 'a.md', content: '' })).exact, 'a.md\n\n(empty)');
});
