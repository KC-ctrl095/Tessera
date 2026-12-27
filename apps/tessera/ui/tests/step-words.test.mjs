// What a step of the work is called: in the opened turn (lib/stepWords.ts), and while it
// runs, on the turn's own line (lib/liveToolLabel.ts). And where the whole chat stands (lib/turnState.ts).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { live, state, tools, why, words } from './fixtures/transcript.mjs';

const T = 'mcp__tessera__';
const jobs = { 'job-1': '“Build the app”', 'job-2': 'link_check.py' };
const told = (name, args = {}, running = false) => { const { verb, what, where } = words.stepWords(name, args, running, id => jobs[id]); return [verb, what, where && `on ${where}`].filter(Boolean).join(' '); };

test('a step is told by what it did and what to', () => {
  assert.equal(told('read', { path: 'crates/core/boards.rs' }), 'Read boards.rs');
  assert.equal(told('Read', { file_path: 'a/b.ts' }, true), 'Reading b.ts');
  assert.equal(told('read', { paths: ['a.ts', 'x/b.ts'] }), 'Read a.ts, b.ts');
  assert.equal(told('read', { paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] }), 'Read a.ts, b.ts and 2 more');
  assert.equal(told('Edit', { file_path: 'a/b.ts' }), 'Edited b.ts');
  assert.equal(told('write', { path: 'new.ts' }), 'Wrote new.ts');
  assert.equal(told('grep', { pattern: 'nut|bolt', path: 'handbook/rules.md' }), 'Searched for “nut|bolt” in rules.md');
  assert.equal(told('glob', { pattern: '**/*.md' }), 'Looked for **/*.md');
  assert.equal(told('web_search', { query: 'weather tomorrow' }), 'Searched the web for “weather tomorrow”');
  assert.equal(told('web_fetch', { url: 'https://www.example.org/a/b?q=1#x' }), 'Read example.org/a/b');
  assert.equal(told('NotebookEdit', { notebook_path: 'plots/yield.ipynb' }), 'Edited yield.ipynb');
  assert.equal(told('message_bot', { bot: 'remi', text: 'Hi' }), 'Asked @remi');
  assert.equal(told('agent', { tasks: [{ name: 'Look' }, { name: 'Check' }] }), 'Started 2 helpers');
  assert.equal(told('agent', { tasks: [{ name: 'Look' }] }), 'Started a helper');
});

test('a step is not told as something else than what it did', () => {
  for (const [name, args, now, done] of [
    // An answer to a helper's request, and a change to the files, are no look.
    ['agents', { action: 'approve', name: 'Look' }, 'Approving a request of Look', 'Approved a request of Look'],
    ['agents', { action: 'decline', name: 'Look' }, 'Declining a request of Look', 'Declined a request of Look'],
    ['agents', { action: 'approve' }, 'Approving a helper’s request', 'Approved a helper’s request'],
    ['agents', { action: 'define', name: 'reviewer' }, 'Saving a helper type', 'Saved a helper type'],
    ['agents', { action: 'types' }, 'Listing helper types', 'Listed the helper types'],
    ['agents', { action: 'mark', name: 'Look' }, 'Noting changes as merged', 'Noted a helper’s changes as merged'],
    ['agents', { action: 'apply', name: 'Look' }, 'Applying the changes of Look', 'Applied the changes of Look'],
    ['agents', { action: 'discard', name: 'Look' }, 'Discarding the changes of Look', 'Discarded the changes of Look'],
    ['agents', { action: 'status' }, 'Checking on helpers', 'Checked on the helpers'],
    ['lsp', { action: 'rename', symbol: 'a', new_name: 'b' }, 'Renaming a to b', 'Renamed a to b'],
    ['lsp', { action: 'rename' }, 'Renaming in the code', 'Renamed a name in the code'],
    ['lsp', { action: 'references', symbol: 'a' }, 'Checking code', 'Checked the code'],
    ['skill_manage', { action: 'create', name: 'pdf' }, 'Saving the instructions for pdf', 'Saved the instructions for pdf'],
    ['skill_manage', { action: 'delete', name: 'pdf' }, 'Removing the instructions for pdf', 'Removed the instructions for pdf'],
    ['skill_manage', { action: 'delete' }, 'Removing instructions', 'Removed instructions'],
    ['skill', { name: 'photo-backup' }, 'Reading the instructions for photo-backup', 'Read the instructions for photo-backup'],
    ['schedule', { action: 'create', name: 'Backup' }, 'Scheduling “Backup”', 'Scheduled “Backup”'],
    ['schedule', { action: 'update', id: 'j1' }, 'Updating a scheduled task', 'Changed a scheduled task'],
    ['schedule', { action: 'delete', id: 'j1' }, 'Removing a scheduled task', 'Removed a scheduled task'],
    ['schedule', { action: 'end', id: 'j1' }, 'Ending a scheduled task', 'Ended a scheduled task'],
    ['notify', { title: 'Done' }, 'Posting a notice', 'Sent a notification'],
    ['notify', { body: 'Call', at: '18:00' }, 'Setting a reminder', 'Set a reminder'],
    ['notify', { cancel: 3 }, 'Canceling a reminder', 'Canceled a reminder'],
    ['memory', { action: 'add', content: 'x', preview: true }, 'Checking a change to saved details', 'Checked a change to saved details'],
    ['memory', { action: 'add', content: 'x' }, 'Saving a detail', 'Saved a detail'],
    ['recall', { query: 'budget', scope: 'all' }, 'Searching past chats for “budget”', 'Searched past chats for “budget”'],
    ['recall', { query: 'budget' }, 'Searching this chat for “budget”', 'Searched this chat for “budget”'],
    ['recall', { seq: 14 }, 'Looking back in this chat', 'Looked back in this chat'],
    ['recall', { seq: 14, session_id: 's1' }, 'Looking back in another chat', 'Looked back in another chat'],
    ['recall', { artifact: 'art_9', offset: 3 }, 'Reading an earlier result', 'Read an earlier result'],
    ['desktop', { action: 'click', x: 1, y: 2 }, 'Clicking on the desktop', 'Clicked on the desktop'],
    ['desktop', { action: 'click', machine: 'Office PC' }, 'Clicking on Office PC', 'Clicked on Office PC'],
    ['desktop', { action: 'screenshot', machine: 'Office PC' }, 'Looking at the screen on Office PC', 'Looked at the screen on Office PC'],
    ['desktop', { action: 'key', keys: 'ctrl+c' }, 'Pressing ctrl+c', 'Pressed ctrl+c'],
    ['machines', { action: 'ls', machine: 'Office PC' }, 'Listing files on Office PC', 'Listed a folder on Office PC'],
    ['machines', { action: 'screenshot', machine: 'Office PC' }, 'Looking at the screen on Office PC', 'Looked at the screen on Office PC'],
    ['machines', { action: 'screenshot' }, 'Looking at the screen of a device', 'Looked at the screen of a device'],
    ['whiteboard', { action: 'look', id: 'x' }, 'Looking at a visual', 'Looked at a visual'],
    ['whiteboard', { action: 'read', id: 'x' }, 'Reading a visual', 'Read a visual'],
    ['job', { action: 'wake', when: 'after' }, 'Setting a time to go on', 'Set a time to go on'],
    ['job', { action: 'wake', when: 'after', for: 'Waiting for The training.' }, 'Setting up the wait for the training', 'Waits for the training'],
    ['job', { action: 'wake', when: 'exit', id: 'job-1' }, 'Setting up the wait for “Build the app”', 'Waits for “Build the app”'],
    ['job', { action: 'wake', when: 'exit' }, 'Setting up the wait for a running task', 'Waits for a running task'],
    ['job', { action: 'wake', when: 'file', path: 'out/done.txt' }, 'Setting up the wait for a file', 'Waits for a file'],
    ['BashOutput', { bash_id: 'job-2' }, 'Checking link_check.py', 'Checked link_check.py'],
    ['SendMessage', { to: 'a1b2', message: 'x' }, 'Messaging a helper', 'Messaged a helper'],
    ['Monitor', { command: 'tail -f x', description: 'Watch the log' }, 'Watch the log', 'Watch the log'],
    ['ExitPlanMode', { plan: 'x' }, 'Updating the plan', 'Updated the plan'],
  ]) {
    assert.equal(told(name, args, true), now, `${name} ${JSON.stringify(args)}`);
    assert.equal(told(name, args), done, `${name} ${JSON.stringify(args)}`);
  }
});

test('what did not work out is not told as done, nor what changed nothing', () => {
  const ended = (name, args, said, failed = !said) => { const { verb, what, where } = words.stepWords(name, args, false, undefined, said, failed); return [verb, what, where && `on ${where}`].filter(Boolean).join(' '); };
  for (const [name, args, told] of [
    ['read', { path: 'a/b.ts' }, 'Couldn’t read b.ts'],
    ['Edit', { file_path: 'a/b.ts' }, 'Couldn’t edit b.ts'],
    ['grep', { pattern: 'due', path: 'src' }, 'Couldn’t search for “due” in src'],
    ['web_search', { query: 'weather' }, 'Couldn’t search the web for “weather”'],
    ['agent', { tasks: [{}, {}] }, 'Couldn’t start 2 helpers'],
    ['machines', { action: 'read', machine: 'Office PC', path: '/a/b.txt' }, 'Couldn’t read b.txt on Office PC'],
  ]) assert.equal(ended(name, args), told);
  assert.equal(ended('edit', { path: 'site/schedule.js' }, 'No change: schedule.js already reads like that'), 'No change to schedule.js');
  assert.equal(ended('write', { path: 'schedule.js' }, 'Wrote 12 lines'), 'Wrote schedule.js');
});

test('the folder everything is in is not named', () => {
  for (const path of ['.', './']) assert.equal(told('grep', { pattern: 'due', path }), 'Searched for “due”');
  assert.equal(told('grep', { pattern: 'due', path: 'src' }), 'Searched for “due” in src');
});

test('a row stays short whatever was called with, and an address says nothing of a sign-in', () => {
  const all = (name, args) => { const { verb, what, where } = words.stepWords(name, args, false, undefined); return `${verb} ${what} ${where ?? ''}`; };
  for (const [name, args] of [
    ['bash', { command: `python3 -c "${'x = 1; '.repeat(10000)}"` }],
    ['browser', { action: 'open', url: `https://example.org/${'a'.repeat(50000)}` }],
    ['read', { path: `/a/${'b'.repeat(5000)}` }], ['glob', { pattern: '*'.repeat(5000) }], ['skill', { name: 'x'.repeat(5000) }], ['share_file', { name: 'x'.repeat(5000) }],
    ['machines', { action: 'read', path: 'a', machine: 'x'.repeat(5000) }], ['browser', { action: 'needs_user', reason: 'x '.repeat(5000) }], [`mcp__${'x'.repeat(30)}__${'y'.repeat(5000)}`, {}],
  ]) assert.ok(all(name, args).length < 260, `${name}: ${all(name, args).length}`);
  for (const [url, shown] of [
    ['https://user:pw@host.example/a?token=1#x', 'Opened host.example/a'], ['user:pw@host.example', 'Opened host.example'], ['https://www.example.org/@name/post', 'Opened example.org/@name/post'],
    ['data:text/html;base64,AAAA', 'Opened a web page'], ['about:blank', 'Opened a web page'], ['file:///tmp/a.html', 'Opened /tmp/a.html'],
  ]) assert.equal(told('browser', { action: 'open', url }), shown);
  assert.equal(told('bash', { command: 'curl x', description: 'Fetch https://user:pw@api.service.example/v1?key=SECRET again' }), 'Fetch api.service.example again');
});

test('a command is told by what its agent says it does, else as it was typed', () => {
  assert.equal(told('bash', { command: 'cd a && make', description: 'Build the index pages' }), 'Build the index pages');
  assert.equal(told('Bash', { command: 'cd a && make', description: 'Build the index pages.\nMore' }), 'Build the index pages');
  assert.equal(told('bash', { command: 'cd /home/me/a && FOO=1 nice -n 19 make all | tail -3' }), 'make all | tail -3');
  assert.equal(words.stepWords('bash', { command: 'make' }, false).code, true);
  assert.equal(words.stepWords('bash', { command: 'make', description: 'Build it' }, false).code, undefined);
  assert.equal(told('bash', { command: 'cd ui && npm run test -- order' }), 'Ran the tests');
  assert.equal(told('bash', { command: 'pytest' }, true), 'Running the tests');
  assert.equal(told('bash', {}), 'Ran a command');
  assert.equal(told('machines', { action: 'run', machine: 'Office PC', command: 'ls', description: 'Look at the files' }), 'Look at the files on Office PC');
});

test('a background command is named where it is waited for', () => {
  assert.equal(told('job', { action: 'wait', id: 'job-1' }, true), 'Waiting for “Build the app”');
  assert.equal(told('job', { action: 'wait', id: 'job-2' }), 'Waited for link_check.py');
  assert.equal(told('job', { action: 'kill', id: 'job-2' }), 'Stopped link_check.py');
  assert.equal(told('job', { action: 'wait', id: 'gone' }), 'Waited for a running task');
});

test('a command line is read from the command that does the work', () => {
  for (const [line, own] of [
    ['cd /a/b && python3 links.py --all', 'python3 links.py --all'],
    ['export PATH=$HOME/bin:$PATH; source ~/.cargo/env && cargo build --release', 'cargo build --release'],
    ['set -e\ncd a\nnpm run build', 'npm run build'],
    ['timeout 60 nice -n 19 make', 'make'],
    ['FOO="a b" BAR=1 ./run.sh x', './run.sh x'],
    ['echo "a && b" && ls', 'ls'],
    ['cd a', 'cd a'],
    ['ls -la', 'ls -la'],
  ]) assert.equal(live.commandWords(line), own, line);
});

test('Claude Code and bridged names tell the same as native ones', () => {
  for (const [a, b] of [['Bash', 'bash'], ['Read', 'read'], ['Grep', 'grep'], ['WebSearch', 'web_search'], ['WebFetch', 'web_fetch'], ['Write', 'write'], ['Skill', 'skill']])
    assert.equal(told(a), told(b), a);
  for (const name of ['bash', 'read', 'edit', 'web_search', 'recall', 'whiteboard', 'machines', 'browser']) assert.equal(told(T + name), told(name), name);
});

test('a browser step says what it acted on, not the number its call has for it', () => {
  const T = (args, said, running = false) => { const { verb, what } = words.stepWords('browser', args, running, undefined, said); return [verb, what].filter(Boolean).join(' '); };
  assert.equal(T({ action: 'click', ref: '9' }, 'Clicked button "Add to cart" [9]. the page changed (3 updates) Page: Shop — https://shop.example.com/'), 'Clicked “Add to cart”');
  assert.equal(T({ action: 'click', ref: '9' }, 'Clicked div [9].'), 'Clicked on the page');
  assert.equal(T({ action: 'click', ref: '9' }, undefined, true), 'Clicking on a page');
  assert.equal(T({ action: 'click', text: 'Next' }, undefined, true), 'Clicking “Next”');
  assert.equal(T({ action: 'type', ref: 'e1', text: 'kobo clara', submit: true }, 'Typed "kobo clara" into textbox "Search" [e1] and pressed Enter.\nResults'), 'Typed “kobo clara” into “Search” and pressed Enter');
  assert.equal(T({ action: 'type', ref: 'e2', text: 'x' }, 'Typed 12 characters into password "Password" [e2].'), 'Typed 12 characters into “Password”');
  // What is typed is shown only as its tool tells it.
  assert.equal(T({ action: 'type', ref: 'e2', text: 'my own words' }, undefined, true), 'Typing on a page');
  assert.equal(T({ action: 'type', ref: 'e2', text: 'my own words' }, 'no answer'), 'Typed on the page');
  assert.equal(T({ action: 'select', ref: 'e3', text: 'Newest' }, 'Selected "Newest first" in combobox "Sort by" [e3].'), 'Chose “Newest first” in “Sort by”');
  assert.equal(T({ action: 'open', url: 'https://www.example.org/a?b=1' }, 'Example'), 'Opened example.org/a');
  assert.equal(T({ action: 'snapshot' }, 'Shop'), 'Read the page');
  assert.equal(T({ action: 'press', key: 'Enter' }, 'Pressed Enter.'), 'Pressed Enter');
  assert.equal(T({ action: 'needs_user', reason: 'Sign in to the shop' }, 'Done'), 'Asked you: Sign in to the shop');
  for (const action of 'open tabs navigate back forward reload snapshot click upload type press select scroll wait screenshot dialog show needs_user close'.split(' ')) for (const running of [false, true])
    assert.match(T({ action }, 'x', running), /^[A-Z][a-z]+ [a-z ]+$/, action);
});

test('a tool Tessera does not know is named, with whose it is', () => {
  assert.equal(told('mcp__calendar__list_events'), 'Used calendar, list events');
  assert.equal(told('mcp__claude_ai_Google_Drive__search'), 'Used Google Drive, search');
  assert.equal(told('PushNotification'), 'Used Push Notification');
  assert.equal(told('constructor'), 'Used constructor');
  assert.equal(told(''), 'Took another step');
});

test('every tool of the server has words of its own', () => {
  const native = 'read write edit bash grep glob job web_search web_fetch browser task tools memory recall skill skill_manage agent agents schedule message_bot whiteboard note notify share_file docs save_secret settings machines desktop lsp'.split(' ');
  const aliases = Object.keys(JSON.parse(fs.readFileSync(new URL('../src/lib/tool-presentation.json', import.meta.url), 'utf8')));
  for (const name of [...native, ...aliases]) for (const running of [false, true]) {
    const said = told(name, {}, running);
    assert.match(said, /^[A-Z][a-z]+( [^#_]+)?$/, name);
    assert.doesNotMatch(said, /^Us(ed|ing) (?!the (browser|desktop)|another computer)|another step|an action/, `${name}: ${said}`);
  }
});

test('what the agent draws is a visual, never a board, while it works and after', () => {
  const now = (args, preparing = false) => live.liveToolLabel(T + 'whiteboard', args, preparing);
  assert.equal(now(undefined, true), 'Drawing');
  assert.equal(now({ action: 'show', title: 'Parts' }), 'Drawing');
  assert.equal(now({ action: 'look' }), 'Looking at a visual');
  assert.equal(now({ action: 'delete' }), 'Removing a visual');
  for (const action of ['show', 'ask', 'read', 'look', 'list', 'delete', undefined]) assert.doesNotMatch(`${now({ action })} ${told('whiteboard', { action })}`, /board/i);
  assert.equal(told('whiteboard', { action: 'show' }), 'Drew a visual');
});

test('the name of a goal or step an agent wrote for itself is its first words', () => {
  for (const [text, name] of [
    ['Plan the reading corner (12 seats by autumn): no screens, plenty of light', 'Plan the reading corner'],
    ['FIRST: new INDEX page (a/site.py): two columns, short titles', 'FIRST: new INDEX page'],
    ['Read, sort, label the books; second look; put them on the shelf', 'Read, sort, label the books'],
    ['The 40-page catalogue: parked on May 3 until the cover is done', 'The 40-page catalogue'],
    ['Print the leaflets by noon Jun 10/11 (the first by Friday)', 'Print the leaflets by noon Jun 10/11'],
    ['Fix the reconnect. Then measure it again.', 'Fix the reconnect'],
    ['Read `a.ts` and **b.ts**', 'Read a.ts and b.ts'],
    ['Ship v1.2 to node.example', 'Ship v1.2 to node.example'],
    ['Read', 'Read'],
    ['Notes:', 'Notes'],
  ]) assert.equal(words.headline(text), name, text);
});

test('the line of a turn at work names what runs, never a command line, an address or an ID', () => {
  const says = (name, args) => [live.liveToolLabel(name, args, false, id => jobs[id])].flat().join(' ');
  assert.equal(says('bash', { command: 'cd a && make', description: 'Build the index pages' }), 'Build the index pages');
  assert.equal(says('bash', { command: 'cd /x && python3 link_check.py --token abc' }), 'Running link_check.py');
  assert.equal(says('bash', { command: 'cargo build --release -p core' }), 'Running cargo build');
  assert.equal(says('bash', { command: 'curl https://example.org/private?x=1' }), 'Fetching from the web');
  assert.equal(says('bash', { command: '"$X" $(cat secret)' }), 'Running a command');
  for (const [command, words] of [
    // Written, not read.
    ["cat > b.py <<'EOF'\nprint(1)\nEOF", 'Writing a file'], ['cat a.txt b.txt >> all.txt', 'Writing a file'], ["sed -i 's/a/b/' x.ts", 'Editing a file'], ["sed -E --in-place=.bak 's/a/b/' x.ts", 'Editing a file'],
    ['cat a.txt 2>/dev/null', 'Reading files'], ['head -5 a.txt 2>&1', 'Reading files'], ["awk '$3 > 5' a.txt", 'Reading files'], ["sed -n '1,5p' x.ts", 'Reading files'], ['cat a.txt; echo x > y', 'Reading files'],
    // No name at all.
    ['for f in *; do echo $f; done', 'Running a command'], ['if [ -f x ]; then cat x; fi', 'Running a command'], ['while true; do make; done', 'Running a command'], ['cd a; cd b', 'Running a command'], ['echo hi', 'Running a command'],
    ['python3 -c "print(1)"', 'Running a command'], ['python3 -c print', 'Running a command'], ['node -e go', 'Running a command'], ['bash -c "rm -rf /tmp/x"', 'Running a command'], ["python3 - <<'EOF'\nx\nEOF", 'Running a command'],
    // The program and its part or script, not what it is given.
    ['uv run app.py', 'Running app.py'], ['uv sync', 'Running uv sync'], ['bun run build', 'Running bun run build'], ['npm run dev -- --port 1', 'Running npm run dev'], ['python3 -m http.server 80', 'Running http.server'],
    ['cargo run -- hello', 'Running cargo run'], ['cargo run hello', 'Running cargo run'], ['git -C repo status', 'Running git status'], ['kubectl -n private get pods', 'Running kubectl get'], ['docker run ubuntu', 'Running docker run'],
    ['git commit -m "Fix secret thing"', 'Running git commit'], ['systemctl --user restart private', 'Running systemctl restart'],
  ]) assert.equal(says('bash', { command }), words, command);
  assert.equal(says('machines', { action: 'run', machine: 'Office PC', command: 'cargo test' }), 'Running the tests on Office PC');
  assert.equal(says('machines', { action: 'run', command: 'cargo test' }), 'Running a command on a device');
  assert.equal(says('machines', { action: 'run', command: 'cargo test', description: 'Test the core' }), 'Test the core');
  // What a described command does goes on being what is going on while its end is waited for.
  assert.equal(says('job', { action: 'wait', id: 'job-1' }), 'Build the app');
  assert.equal(says('job', { action: 'wait', id: 'job-2' }), 'Waiting for link_check.py');
  assert.equal(says('job', { action: 'wait', id: 'gone' }), 'Waiting for a running task');
  assert.equal(says('message_bot', { bot: '@remi', wait: true }), 'Waiting for @remi');
  assert.equal(says('agents', { action: 'message', name: 'Look' }), 'Messaging Look');
});

test('only a command that runs tests is called the tests', () => {
  for (const command of ['cargo test', 'cargo test -p core --lib', 'cd ui && npm test', 'CI=1 npm run test', 'npx vitest run', 'python3 -m pytest -q', 'go test ./...', 'node --test tests/a.mjs', 'cargo fmt; cargo nextest run'])
    assert.ok(live.runsTests(command), command);
  for (const command of ['ls tests', 'grep test a.txt', 'echo npm test', 'npm run build', "cat > run.sh <<'X'\nnpm test\nX", 'git commit -m "test"', undefined])
    assert.ok(!live.runsTests(command), String(command));
  // A page of blank lines is read once, not once for each of them.
  const before = performance.now();
  assert.ok(live.runsTests(`${'\n'.repeat(200000)}npm test`));
  assert.ok(performance.now() - before < 2000);
});

// ── the header ──
const model = { provider: 'p', model: 'm' };
const user = (seq, ts, author) => ({ kind: 'user', seq, ts, content: [{ type: 'text', text: 'Go.' }], ...(author ? { author } : {}) });
const call = (seq, ts, name = 'read', args = { path: 'a.ts' }) => ({ kind: 'assistant', seq, ts, model, stop: 'tool_use', content: [{ type: 'tool_call', id: `c${seq}`, name, arguments: args }] });
const result = (seq, ts, of) => ({ kind: 'tool_result', seq, ts, call_id: `c${of}`, tool: 'read', content: [], is_error: false });
const answer = (seq, ts) => ({ kind: 'assistant', seq, ts, model, stop: 'stop', content: [{ type: 'text', text: 'Done.' }] });
const session = (entries, more = {}) => ({ info: { id: 's', status: 'running', kind: 'chat' }, approvals: [], running: {}, streaming: null, entries, turnStart: 90000, statusSince: 90000, ...more });
const says = s => { const { verb, since, kind } = state.currentActivity(s); return [verb, since, kind]; };

test('the agent works from the message on, before its first word and after it, for as long as the turn', () => {
  assert.deepEqual(says(session([user(1, 1000)])), ['Working', 1000, 'working']);
  assert.deepEqual(says(session([answer(1, 500), user(2, 1000)], { streaming: { content: [], startedAt: 95000 } })), ['Working', 1000, 'working']);
  // A page opened late counts from the message, not from when it opened.
  assert.deepEqual(says(session([user(1, 1000), call(2, 2000), result(3, 3000, 2)])), ['Working', 1000, 'working']);
  assert.deepEqual(says(session([user(1, 1000), call(2, 2000), result(3, 3000, 2)], { streaming: { content: [], startedAt: 95000 } })), ['Working', 1000, 'working']);
  // Its message is on an older page.
  assert.deepEqual(says(session([call(2, 2000), result(3, 3000, 2)])), ['Working', 2000, 'working']);
});

test('work woken by a report counts from what woke it', () => {
  // The agent had answered and rested.
  assert.deepEqual(says(session([user(1, 1000), answer(2, 2000), user(3, 80000, 'subagent:x'), call(4, 81000), result(5, 82000, 4)])), ['Working', 80000, 'working']);
});

test('steps, reasoning, asks and helpers win over the general words', () => {
  const at = [user(1, 1000), call(2, 2000, 'Bash', { command: 'npm test' })];
  const running = (name, id) => ({ running: { [id]: { call_id: id, name, startedAt: 91000 } } });
  assert.deepEqual(says(session(at, running('Bash', 'c2'))), ['Running the tests', 91000, 'tool']);
  const helper = args => says(session([user(1, 1000), call(2, 2000, 'agent', args)], running('agent', 'c2')))[0];
  assert.equal(helper({ tasks: [{ name: 'Checks' }], wait: true }), 'Waiting for Checks');
  assert.equal(helper({ tasks: [{}], wait: true }), 'Waiting for a helper');
  assert.equal(helper({ tasks: [{ name: 'a' }, { name: 'b' }], wait: true }), 'Waiting for 2 helpers');
  assert.equal(helper({ tasks: [{ name: 'a' }] }), 'Starting a helper');
  assert.equal(says(session([user(1, 1000), call(2, 2000, 'mcp__calendar__list')], running('mcp__calendar__list', 'c2')))[0], 'Using calendar');
  assert.equal(says(session(at, { streaming: { startedAt: 95000, content: [{ type: 'thinking', text: 'Hm.' }] } }))[0], 'Thinking');
  assert.equal(says(session(at, { info: { id: 's', status: 'awaiting_approval', kind: 'chat' } }))[0], 'Needs you');
});

/** Why a call didn't work out, by what the agent was told, in a chat with these facts. */
const whyNot = (name, args, text, info = {}, details) => why.whyNot({ name, args, result: { content: [{ type: 'text', text }], is_error: true, details } }, { info: { kind: 'chat', cwd: '/home/ann', permission: 'default', ...info } });

test('who has no tool for a step is told as who may not do it, never as an unknown tool', () => {
  const none = (tool, had = 'read, grep, glob, task, docs') => `Unknown tool \`${tool}\`. Available tools: ${had}.`;
  assert.equal(whyNot('bash', { command: 'rm -r build' }, none('bash'), { bot_id: 'ledger' }), 'Ledger may not run commands.');
  assert.equal(whyNot('write', { path: 'a.md' }, none('write'), { bot_id: 'ledger' }), 'Ledger may not change files.');
  assert.equal(whyNot('mcp__garden__water', {}, none('mcp__garden__water'), { bot_id: 'ledger' }), 'Ledger may not do that.');
  // (A bot that is gone, and Claude Code's own names.)
  assert.equal(whyNot('Bash', { command: 'ls' }, 'Unknown tool `Bash`. Tessera\'s tools here: docs.', { bot_id: 'gone' }), 'This bot may not run commands.');
  for (const [tool, args] of [['read', { path: 'README.md' }], ['bash', { command: 'wc -l a.csv' }], ['machines', { action: 'run', command: 'ls' }]])
    assert.equal(whyNot(tool, args, none(tool, 'web_fetch, web_search'), { private: true }), 'A private chat has no files and no commands.');
  assert.equal(whyNot('task', { goal: 'x' }, none('task', 'web_fetch, web_search'), { private: true }), 'A private chat can only use the web.');
  assert.equal(whyNot('bash', { command: 'ls' }, 'Not executed: tool `bash` is registered but unavailable to this helper: the role excludes it.', { kind: 'subagent' }), 'This helper may not run commands.');
  assert.equal(whyNot('edit', { path: 'a.md' }, none('edit'), { permission: 'read_only' }), 'This chat is set to Read-only.');
  assert.equal(whyNot('str_replace_editor', {}, none('str_replace_editor')), 'The agent tried something Tessera doesn’t have.');
  // The chat was set to something else since: the reason is the one it had then, as the list of its tools tells it.
  for (const [tool, args] of [['bash', { command: 'rm -r build' }], ['edit', { path: 'a.md' }], ['mcp__garden__water', {}]]) for (const permission of ['default', 'ask', 'auto'])
    assert.equal(whyNot(tool, args, none(tool), { permission }), 'This chat was set to Read-only.', `${tool} on ${permission}`);
  assert.equal(whyNot('mcp__tessera__write', { path: 'a.md' }, 'Unknown tool `write`. Tessera\'s tools here: docs, glob, grep, read.'), 'This chat was set to Read-only.');
  assert.equal(whyNot('bash', { command: 'ls' }, none('bash', ['read', 'grep', ...Array.from({ length: 200 }, (_, i) => `mcp__garden__bed_${i}`)].join(', '))), 'This chat was set to Read-only.');
  // It had its commands, so it wasn't that, and Tessera does have it: why isn't known.
  for (const [tool, args] of [['machines', { action: 'list' }], ['agent', { tasks: [{}] }], ['message_bot', {}]]) for (const permission of ['default', 'read_only'])
    assert.equal(whyNot(tool, args, none(tool, 'read, write, edit, bash, grep, docs'), { permission }), undefined, `${tool} on ${permission}`);
  // It never ran: nothing failed.
  assert.equal(tools.notRun(none('bash')), 'Not possible here');
});

test('a very long line in an answer is looked at only at its start', () => {
  const t0 = performance.now();
  whyNot('bash', { command: 'ls' }, 'a'.repeat(150_000), {}, { exit_code: 127 });
  whyNot('bash', { command: 'ls' }, `${'a'.repeat(150_000)} Read-only file system`);
  assert.ok(performance.now() - t0 < 500, `${Math.round(performance.now() - t0)} ms`);
  assert.equal(whyNot('bash', { command: 'rm -r build' }, `${'x'.repeat(5000)}\nrm: cannot remove 'build': Read-only file system`), 'Commands can’t add or remove things right in your home folder.');
});

test('a command that may not touch the home folder itself says so, and only there', () => {
  const refused = (line, command = 'rm -r build', info) => whyNot('bash', { command }, `${line}\n[exit 1 · 0.1s]`, info, { exit_code: 1 });
  const home = 'Commands can’t add or remove things right in your home folder.', elsewhere = 'Commands can’t change anything there.';
  assert.equal(refused("rm: cannot remove 'build': Read-only file system"), home);
  assert.equal(refused('mkdir: cannot create directory ‘./new’: Read-only file system', 'mkdir ./new'), home);
  assert.equal(refused("OSError: [Errno 30] Read-only file system: '/home/ann/notes.txt'", 'python3 make.py'), home);
  assert.equal(refused("touch: cannot touch '/usr/share/x': Read-only file system", 'touch /usr/share/x'), elsewhere);
  assert.equal(refused("rm: cannot remove 'build': Read-only file system", 'rm -r build', { cwd: '/home/ann/garden' }), elsewhere);
  // Which folder it was in by then isn't known.
  assert.equal(refused("rm: cannot remove 'build': Read-only file system", 'cd /srv && rm -r build'), elsewhere);
  assert.equal(whyNot('machines', { machine: 'attic', action: 'run', command: 'rm -r build' }, "rm: cannot remove 'build': Read-only file system"), elsewhere);
});

test('what went wrong with a file, a page or a password is said in one sentence, and nothing is made up', () => {
  for (const [name, args, text, want] of [
    ['share_file', { path: 'out/Seeds 2027.xlsx' }, 'No such file or directory (os error 2)', '“Seeds 2027.xlsx” isn’t there.'],
    ['read', { paths: ['a.md', 'gone.md'] }, 'Cannot read notes/gone.md: No such file or directory (os error 2)', '“gone.md” isn’t there.'],
    ['read', { path: 'src/' }, 'Cannot read src: Is a directory (os error 21)', '“src” is a folder, not a file.'],
    ['edit', { path: 'a.md', old: 'x' }, 'replacement 1: `old` text not found. Re-read the file and copy the text exactly, or use `lines`.', 'The lines to change weren’t found in the file.'],
    ['web_fetch', { url: 'https://example.org' }, 'Sign-in needed (HTTP 401). Use `browser` to sign in.', 'The page wants a sign-in.'],
    ['web_fetch', { url: 'https://example.org' }, 'A plain read of example.org failed earlier in this chat. Not fetched again. Previous result: This site blocks automated readers (HTTP 403). Try another source.', 'The site doesn’t let the agent read it now.'],
    ['machines', { machine: 'attic', action: 'read', path: 'a' }, 'attic is offline right now.', 'attic is offline.'],
    ['save_secret', { description: 'Login of the weather station' }, 'The user leaves what they type in the chat (Settings → Privacy & safety). To save it, call this without its values: a card asks them for it.', '“Keep passwords and keys out of chats” is turned off in Settings.'],
    ['whiteboard', { action: 'show' }, 'No such file or directory (os error 2)', undefined],
    ['mcp__garden__water', {}, 'The pump did not answer.', undefined],
  ]) assert.equal(whyNot(name, args, text), want, text);
  assert.equal(whyNot('bash', { command: 'jq . a.json' }, 'bash: line 1: jq: command not found\n[exit 127 · 0.0s]', {}, { exit_code: 127 }), '“jq” isn’t installed here.');
  assert.equal(whyNot('bash', { command: 'make' }, 'cat: a: No such file or directory\n[exit 2 · 0.0s]', {}, { exit_code: 2 }), undefined);
});

test('a call that only turned its tool on is no failure: it makes no row and is not counted', () => {
  const off = { content: [{ type: 'text', text: '`share_file` was off to keep things simple; it is on from your next step. Call it again.' }], is_error: true };
  assert.equal(tools.quietTool('share_file', { path: 'a' }, off), true);
  assert.equal(tools.quietTool('share_file', { path: 'a' }, { ...off, content: [{ type: 'text', text: 'No such file or directory (os error 2)' }] }), false);
  assert.equal(tools.quietTool('read', { path: 'a' }, { content: [{ type: 'text', text: off.content[0].text }], is_error: false }), false);
});
