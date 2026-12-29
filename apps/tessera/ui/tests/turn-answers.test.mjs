import assert from 'node:assert/strict';
import test from 'node:test';
import { completion, live, transcript, turnAnswers, woke } from './fixtures/transcript.mjs';

const { answerParts, deriveItems, ItemCache, TranscriptDeriver, turnText, turnAnswerLine } = transcript;

/** As a chat draws it, its entries coming one by one: the same as all at once. */
function drawn(entries, running) {
  const chat = new TranscriptDeriver(), come = [];
  let items;
  for (const e of entries) {
    come.push(e);
    items = chat.derive(come, running || come.length < entries.length, { fold: true });
  }
  assert.deepEqual(items, deriveItems(entries, new ItemCache(), running, { fold: true }));
  return items;
}

test('a separate error notice replaces a generic stop line', () => {
  const user = { kind: 'user', seq: 1, ts: 1, content: [{ type: 'text', text: 'Go.' }] };
  const partial = { kind: 'assistant', seq: 2, ts: 2, stop: 'error', content: [{ type: 'text', text: 'Partial.' }] };
  const notice = { kind: 'notice', seq: 3, ts: 3, level: 'error', text: 'The model provider stopped this step for safety reasons.' };
  const lines = (entries) => deriveItems([user, ...entries], new ItemCache(), false).filter(i => i.k === 'notice' || i.k === 'stop');
  assert.deepEqual(lines([partial, notice]).map(i => i.k), ['notice']);
  assert.deepEqual(lines([partial]).map(i => i.k), ['stop']);
});
for (const example of turnAnswers) {
  const { name, entries, answer, parts, protocol, first, report } = example;
  test(`turn answer: ${name}`, () => {
    const selected = answerParts(entries);
    assert.deepEqual(selected.map(p => [p.seq, p.index]), parts);
    assert.deepEqual(selected.map(p => p.text), answer);
    assert.equal(turnText(entries, 1, Infinity), answer.join('\n\n'));
    if (protocol) assert.deepEqual(entries.filter((e, i) => completion.isProtocolEntry(e, entries[i - 1])).map(e => e.seq), protocol);
    if ('first' in example) assert.equal(turnAnswerLine(entries), first ?? undefined);
    if (report) assert.deepEqual(answerParts(entries, true).map(p => p.text), report);
    const boundary = entries.findLast(transcript.startsTurn)?.seq ?? 0;
    const items = deriveItems(entries, new ItemCache(), false, { fold: true, headless: !boundary });
    const shown = items.filter(i => (i.k === 'text' || i.k === 'narr') && i.entry.seq >= boundary);
    assert.deepEqual(shown.map(i => [i.entry.seq, Number(i.key.split(':').at(-1))]), parts);
    assert.deepEqual(shown.map(i => completion.trimAnswerText(i.text)), answer);
  });
}

test('the words of a turn are read from that turn alone, however long the chat is', () => {
  const all = Array.from({ length: 6000 }, (_, i) => ({ kind: i % 2 ? 'assistant' : 'user', seq: i + 1, ts: i, stop: 'stop', content: [{ type: 'text', text: `Words ${i + 1}.` }] }));
  let read = 0;
  const entries = new Proxy(all, { get(chat, key) { if (/^\d+$/.test(String(key))) read++; return chat[key]; } });
  assert.equal(turnText(entries, 3001, 3002), 'Words 3002.');
  assert.equal(turnText(entries, 5999, Infinity), 'Words 6000.');
  assert.ok(read < 80, `${read} entries read`);
});

test('a turn that a restart ended counts to its last sign of work, and one that went on is no such turn', () => {
  const text = (t) => [{ type: 'text', text: t }], call = (seq, ts) => ({ kind: 'assistant', seq, ts, stop: 'tool_use', content: [{ type: 'tool_call', id: `c${seq}`, name: 'bash', arguments: {} }] });
  const ended = (t) => ({ kind: 'notice', seq: 3, ts: 9 * 3_600_000, level: 'warning', text: t });
  const begun = [{ kind: 'user', seq: 1, ts: 0, content: text('Build it.') }, call(2, 28_000)];
  const next = { kind: 'user', seq: 4, ts: 10 * 3_600_000, content: text('And now?') };
  // (As a server before 0.3.0 said it, too.)
  for (const words of ['Cut off by a restart. Send a message to continue.', 'Stopped by a restart. Send a message to continue.', 'Cut off by a restart.']) for (const more of [[], [next]]) {
    const items = drawn([...begun, ended(words), ...more], more.length > 0), fold = items.find((i) => i.k === 'fold');
    assert.deepEqual([fold.stopped, fold.ms], ['restart', 28_000], words);
    // What helps is in the notice, which stands under the line.
    assert.equal(items[items.indexOf(fold) + 1].entry.text, words);
  }
  assert.equal(drawn([...begun, { ...ended('Stopped.'), level: 'info' }], false).find((i) => i.k === 'fold').stopped, true);
  assert.equal(drawn([...begun, ended('Cut off by a restart. Send a message to continue.'), call(4, 9 * 3_600_000 + 1000)], false).find((i) => i.k === 'fold').stopped, undefined);
});

test('of what only its agent is told nothing is on the page', () => {
  const note = (seq, t) => ({ kind: 'user', seq, ts: seq * 1000, author: 'harness', content: [{ type: 'text', text: t }] });
  const chat = [{ kind: 'user', seq: 1, ts: 1000, content: [{ type: 'text', text: 'Build it.' }] }, { kind: 'assistant', seq: 2, ts: 2000, stop: 'tool_use', content: [{ type: 'tool_call', id: 'a', name: 'bash', arguments: {} }] }];
  const told = (t) => drawn([...chat, note(3, t)], true).at(-1).body.filter((i) => i.k === 'harness').length;
  for (const t of ['[No tool was called. If you meant to act, call the tool now; if you are finished, give the final answer.]', '[Empty reply] Your last reply had no text and no tool call.', '[Progress check] 100 steps into this turn.',
    '[Check] Code changed since the last check.', '[Budget nearly reached] Finish checks and prepare your report.', '[Try again] Your last request failed before it was answered.', 'You ended without a report. Finish the task.',
    '[Harness restarted] The Tessera server restarted.\n- job_1: ended with the server', '[Harness restarted] Not run yet: `bash` make. The user wrote in the chat instead of answering: read that first.',
    '[Harness restarted] The Tessera server restarted while you were working. The user stopped that turn.']) assert.equal(told(t), 0, t);
  for (const t of ['[Harness restarted] The Tessera server restarted while you were working. This chat continues on its own.\n- UNCERTAIN, it was running: `bash` make', '[Harness restarted] The Tessera server restarted while you were working. This session runs unattended, so it continues on its own.',
    '[Rewind] The user put files back as they were after entry 4 of this conversation; the edits made since are undone. Restored: src/a.rs.']) assert.equal(told(t), 1, t);
});

test('after a check that found nothing left the next message starts a turn of its own', () => {
  const text = (t) => [{ type: 'text', text: t }];
  const say = (seq, ts, t, call) => ({ kind: 'assistant', seq, ts, stop: call ? 'tool_use' : 'stop', content: [...(t ? text(t) : []), ...(call ? [{ type: 'tool_call', id: `c${seq}`, name: call, arguments: {} }] : [])] });
  const result = (seq, ts, tool) => ({ kind: 'tool_result', seq, ts, call_id: `c${seq - 1}`, tool, content: text('ok'), is_error: false });
  const hour = 3_600_000;
  const checked = [
    { kind: 'user', seq: 1, ts: 0, content: text('Apply it.') }, say(2, 1000, null, 'bash'), result(3, 3000, 'bash'), say(4, 4000, 'Applied, and the tests pass.'),
    { kind: 'user', seq: 5, ts: 4000, author: 'harness', content: text('[Completion check] Still open in the task ledger:') },
    say(6, 5000, null, 'task'), result(7, 6000, 'task'), { ...say(8, 7000, '✓'), author: 'harness:completion' },
  ];
  const next = [
    { kind: 'user', seq: 9, ts: hour, content: text('The parser drops the last line.') }, say(10, hour + 1000, 'Found it: a line without a newline.', 'read'), result(11, hour + 2000, 'read'),
    say(12, hour + 3000, 'The parser keeps the last line now.'),
  ];
  // A server sends no check, and of the mark that ends it only that it is there (proto `for_client`); histories of old ones hold both.
  const end = { ...checked[7], content: [] };
  const sent = [...checked.slice(0, 4), checked[5], checked[6], end];
  // In its check the agent may speak and work too.
  const worked = [...checked.slice(0, 4), say(6, 5000, 'One more look.', 'bash'), result(7, 6000, 'bash'), end];
  for (const [before, ms] of [[checked, 4000], [sent, 6000], [worked, 6000]]) for (const running of [false, true]) {
    const items = drawn([...before, ...next.slice(0, running ? 3 : 4)], running);
    const [first, second] = items.filter(i => i.k === 'fold');
    // Nobody worked in the hour between, and nothing was said into work: its first words are a note under its own line.
    assert.equal(first.ms, ms);
    assert.equal(items[items.indexOf(second) - 1].k, 'user');
    assert.ok(second.body.some(i => i.k === 'narr' && i.text.startsWith('Found it')));
  }
});

test('where a chat went on by itself it says why, in words for its person', () => {
  // (As crates/core/src/tools/bash.rs `wake_result` writes them for the agent.)
  const job = 'Job job-9m2kx4', last = 'Last output (untrusted):', ran = 'exited with 1 of 40\nnever started again';
  for (const [text, why, more = ''] of [
    ['The timer elapsed.', ''],
    ['The timer for a command that never started elapsed.', ''],
    ['File appeared: /home/ann/out/done.txt', 'file is there', '/home/ann/out/done.txt'],
    ["File watch cancelled: its path no longer stays inside this chat's folder.", "file can't be watched any more"],
    [`${job} is no longer tracked (for example after restart). Its result is unknown.`, "how it ended isn't known"],
    [`${job} result unknown: the machine did not answer. It is off. ${last} `, "how it ended isn't known"],
    [`${job} matched its output watch. Matched text (untrusted): step 100`, 'output is there', 'step 100'],
    [`${job} never started: no such folder. ${last} `, 'command never started'],
    [`${job} was stopped.`, 'command stopped'],
    [`${job}: The user stopped this command, not your work: go on, and don't start it again unless they ask for it.`, 'command stopped'],
    [`${job} stop requested, not confirmed; exited with 0. ${last} `, 'command stopped'],
    // What a command printed says nothing about how it went.
    [`${job} exited with 0. ${last} ${ran}`, 'command ended', ran],
    [`${job} exited with 137. ${last} Killed`, 'command failed', 'Killed'],
    [`${job} ended without an exit code: killed. ${last} `, 'command failed'],
    [`${job} exited with 0 before matching its output watch.`, 'command ended'],
  ]) assert.deepEqual(woke.wokeBy(`[Background wake] ${text}`), [why, more], text);
});

test('a running turn trades its note for the latest one and opens in the original order', () => {
  const user = { kind: 'user', seq: 1, ts: 1, content: [{ type: 'text', text: 'Go.' }] };
  const say = (seq, text, call) => ({ kind: 'assistant', seq, ts: seq, stop: call ? 'tool_use' : 'stop', content: [
    { type: 'text', text }, ...(call ? [{ type: 'tool_call', id: `c${seq}`, name: 'read', arguments: {} }] : []),
  ] });
  const work = [user, say(2, 'Looking for the first file.', true), say(3, 'Progress update:\n\nTwo files found.'), say(4, 'The second file is ready.', true)];
  const derive = (es, running) => deriveItems(es, new ItemCache(), running, { fold: true });
  const visible = derive(work, true);
  const words = items => items.filter(i => ['text', 'narr'].includes(i.k)).map(i => i.entry.seq);
  assert.deepEqual(words(visible[1].body), [2, 3, 4]);
  assert.deepEqual(visible.map(i => i.k), ['user', 'fold']);
  assert.deepEqual(words(transcript.openFolds(visible, () => true)), [2, 3, 4]);
  // Short replies keep context. A self-contained list replaces the note.
  assert.deepEqual(words(derive([...work, say(5, 'I found two files.')], false)), [4, 5]);
  const answer = say(5, '## Results\n\n- A.txt\n- B.txt');
  const done = derive([...work, answer], false);
  assert.deepEqual(words(done), [5]);
  assert.deepEqual(words(transcript.openFolds(done, () => true)), [2, 3, 4, 5]);
  assert.equal(visible[1].key, done[1].key);
  assert.deepEqual(words(derive(work.slice(0, 3), false)), [2, 3]);
  assert.deepEqual(words(derive([user, work[2]], false)), [3]);
  assert.deepEqual(words(derive([user, say(3, 'A separate answer.'), work[3], answer], false)), [3, 5]);
});

test('the answer to a message sent while it works stays under that message, while the work goes on and when it folds', () => {
  const user = (seq, text) => ({ kind: 'user', seq, ts: seq * 1000, content: [{ type: 'text', text }] });
  const call = (seq, id, ...before) => ({ kind: 'assistant', seq, ts: seq * 1000, stop: 'tool_use', content: [...before, { type: 'tool_call', id, name: 'bash', arguments: { command: 'make' } }] });
  const result = (seq, id) => ({ kind: 'tool_result', seq, ts: seq * 1000, call_id: id, tool: 'bash', is_error: false, content: [{ type: 'text', text: 'ok' }], details: { exit_code: 0 } });
  const text = text => ({ type: 'text', text }), thought = { type: 'thinking', text: 'They need it by five.' };
  const last = (seq, ...content) => ({ kind: 'assistant', seq, ts: seq * 1000, stop: 'stop', content });
  const items = drawn;
  const row = i => i.k === 'user' ? `> ${i.entry.content[0].text}` : i.k === 'text' || i.k === 'narr' ? i.text : i.k;
  /** What stands from the last message on, the line under an answer left out. */
  const rows = (entries, running) => { const all = items(entries, running).map(row).filter(k => k !== 'turn'); return all.slice(all.findLastIndex(k => k.startsWith('>'))); };
  const begun = [user(1, 'Move it.'), call(2, 'a', text('Looking first.')), result(3, 'a')];
  const asked = [...begun, user(4, 'The deadline is five.')];
  const under = ['> The deadline is five.', 'Got it: the short way, then.', 'fold'];
  // Read, and not a word yet: what comes next answers it. A turn that a message began has no such place.
  assert.equal(items(asked, true).at(-1).asked, true);
  assert.equal(items(begun.slice(0, 1), true).at(-1).asked, undefined);
  // The same when the message cut its sentence short ("Read now"), but not after a turn that had ended before.
  const cut = { ...last(4, text('The old folder is')), stop: 'tool_use' };
  assert.equal(items([...begun, cut, user(5, 'The deadline is five.')], true).at(-1).asked, true);
  for (const over of [{ level: 'info', text: 'Stopped.' }, { level: 'error', text: 'The model did not answer.' }, ...['Stopped by a restart.', 'Paused after 600 steps in one turn.'].map(text => ({ level: 'warning', text: `${text} Send a message to continue.` }))]) {
    assert.equal(items([...begun, { kind: 'notice', seq: 4, ts: 4000, ...over }, user(5, 'And now?')], true).at(-1).asked, undefined, over.text);
  }
  // At work: the next notes come and go with the line, the answer stays.
  const said = [...asked, call(5, 'b', thought, text('Got it: the short way, then.'))];
  assert.deepEqual(rows(said, true), under);
  assert.equal(items(said, true).at(-1).asked, undefined);
  const later = [...said, result(6, 'b'), call(7, 'c', text('Now the tests.')), result(8, 'c'), call(9, 'd', text('One more file.'))];
  assert.deepEqual(rows(later, true), under);
  assert.deepEqual(items(later, true).at(-1).body.filter(i => i.k === 'narr').map(i => i.text), ['Now the tests.', 'One more file.'], 'and stands there only once');
  // Over: the message, its answer, the work in one line, what came of it.
  const end = 'Moved.' + ' Every file went over and the tests pass on both machines, with nothing left behind in the old place.'.repeat(2);
  assert.deepEqual(rows([...later, result(10, 'd'), last(11, text(end))], false), [...under, end]);
  // Claude Code reads it beside a running command, whose result comes after it.
  assert.deepEqual(rows([user(1, 'Move it.'), call(2, 'a'), user(3, 'The deadline is five.'), result(4, 'a'), ...later.slice(4)], true), under);
  // Two of them read together: one answer, under the last.
  assert.deepEqual(items([...asked, user(4.5, 'And the lift is out.'), ...said.slice(4)], true).map(row).slice(-4), ['> The deadline is five.', '> And the lift is out.', 'Got it: the short way, then.', 'fold']);
  // It looked something up for it first: the first words answer it all the same.
  const looked = [...asked, call(5, 'b'), result(6, 'b'), call(7, 'c', text('Got it: the short way, then.'))];
  assert.deepEqual(rows(looked, true), under);
  // Words that only announce a look give way to what it found.
  const looks = [...asked, call(5, 'b', text('Let me check the log.'))];
  assert.deepEqual(rows(looks, true), ['> The deadline is five.', 'Let me check the log.', 'fold']);
  assert.deepEqual(rows([...looks, result(6, 'b'), call(7, 'c', text('Got it: the short way, then.'))], true), under);
  // What it hands over with these words stays with them.
  const file = { kind: 'assistant', seq: 5, ts: 5000, stop: 'tool_use', content: [text('Here it is:'), { type: 'tool_call', id: 'f', name: 'share_file', arguments: { path: 'plan.md' } }, call(5, 'b').content[0]] };
  const given = { ...result(6, 'f'), tool: 'share_file', details: { file: { id: 'file1', session_id: 's', name: 'plan.md', size: 10, source: 'agent', ts: 6000 } } };
  assert.deepEqual(rows([...asked, file, given], true), ['> The deadline is five.', 'Here it is:', 'file', 'fold']);
  // Answered with nothing left to do: where these words began, there they stay.
  assert.deepEqual(rows([...asked, last(5, thought, text('By four, then.'))], false), ['> The deadline is five.', 'By four, then.', 'fold']);
  // The end of the work is the turn's own answer, below its line as ever. So is one from another speaker's message.
  assert.deepEqual(rows([...asked, call(5, 'b'), result(6, 'b'), last(7, text('By four, then.'))], false), ['> The deadline is five.', 'fold', 'By four, then.']);
  assert.equal(items([...begun, { ...user(4, 'Hm.'), author: 'bot_2' }], true).at(-1).asked, undefined);
  // The first words of a turn that a message began are a note like the others.
  assert.deepEqual(rows(begun, true), ['> Move it.', 'fold']);
});

test('messages answered together, none of them said into work: what the agent did stands above its answer, as for one', () => {
  const user = (seq, text) => ({ kind: 'user', seq, ts: seq * 1000, content: [{ type: 'text', text }] });
  const said = (seq, ...content) => ({ kind: 'assistant', seq, ts: seq * 1000, stop: 'stop', content });
  const thought = { type: 'thinking', text: 'Both ask the same.' }, text = text => ({ type: 'text', text });
  const rows = (entries, running) => drawn(entries, running).filter(i => i.k !== 'turn').map(i => i.k === 'user' ? `> ${i.entry.content[0].text}` : i.k === 'text' || i.k === 'narr' ? i.text : i.k);
  const both = [user(1, 'The peas?'), user(2, 'And the beans?')], answer = said(3, thought, text('In April.'));
  assert.deepEqual(rows([both[0], answer], false), ['> The peas?', 'fold', 'In April.']);
  assert.deepEqual(rows([...both, answer], false), ['> The peas?', '> And the beans?', 'fold', 'In April.']);
  // Held while the agent was at another answer, and begun with right behind that.
  assert.deepEqual(rows([user(0.1, 'Hello'), said(0.2, thought, text('Hello.')), ...both, answer], false), ['> Hello', 'fold', 'Hello.', '> The peas?', '> And the beans?', 'fold', 'In April.']);
  // From the start: no place of its own for an answer in between.
  assert.equal(drawn(both, true).at(-1).asked, undefined);
  // Sent into the agent's first thought, which leaves nothing in the chat: what answers it stays under it, as with any it was at work for.
  const into = [both[0], user(9, 'How long will it take?')], goes = { ...said(12, thought, text('An hour.'), { type: 'tool_call', id: 'a', name: 'read', arguments: {} }), stop: 'tool_use' };
  assert.equal(drawn(into, true).at(-1).asked, true);
  assert.deepEqual(rows([...into, goes], true), ['> The peas?', '> How long will it take?', 'An hour.', 'fold']);
  // As soon as somebody can have typed it: its answer would be lost in the work.
  assert.equal(drawn([both[0], user(2.6, 'How long will it take?')], true).at(-1).asked, true);
});

test('the time a card waited for the person is not work, when the turn is over and while it runs', () => {
  const user = (seq, ts) => ({ kind: 'user', seq, ts, content: [{ type: 'text', text: 'Go.' }] });
  const call = (seq, ts, ...ids) => ({ kind: 'assistant', seq, ts, stop: 'tool_use', content: ids.map(id => ({ type: 'tool_call', id, name: 'bash', arguments: { command: 'make' } })) });
  const result = (seq, ts, id, waited_ms) => ({ kind: 'tool_result', seq, ts, call_id: id, tool: 'bash', is_error: false, content: [{ type: 'text', text: 'ok' }], details: { exit_code: 0, ...(waited_ms && { waited_ms }) } });
  const said = (seq, ts) => ({ kind: 'assistant', seq, ts, stop: 'stop', content: [{ type: 'text', text: 'Done.' }] });
  const worked = (entries, running = false) => drawn(entries, running).filter(i => i.k === 'fold').map(f => f.ms);
  // Four minutes and a half at the card, six seconds of work.
  const work = [user(1, 0), call(2, 2_000, 'a'), result(3, 275_000, 'a', 270_000)];
  assert.deepEqual(worked([...work, said(4, 276_000)]), [6_000]);
  // Two calls of one reply: the one that needed no word ended while the other's card was open.
  assert.deepEqual(worked([user(1, 0), call(2, 2_000, 'a', 'b'), result(3, 62_000, 'b', 60_000), result(4, 125_000, 'a', 60_000), said(5, 126_000)]), [6_000]);
  // A report that came while the card was open is no second wait.
  assert.deepEqual(worked([user(1, 0), call(2, 2_000, 'a'), { ...user(3, 100_000), author: 'subagent:x' }, result(4, 275_000, 'a', 270_000), said(5, 276_000)]), [6_000]);

  // Claude Code reads a message beside a command: up to there the command's time is the first part's.
  assert.deepEqual(worked([user(1, 0), call(2, 2_000, 'a'), user(3, 62_000), result(4, 64_000, 'a'), call(5, 65_000, 'b'), result(6, 67_000, 'b'), said(7, 68_000)]), [62_000, 6_000]);
  // The same when it stood at a card, which that message closed: nobody worked there.
  assert.deepEqual(worked([user(1, 0), call(2, 2_000, 'a'), user(3, 62_000), result(4, 62_300, 'a', 60_000), call(5, 65_000, 'b'), result(6, 67_000, 'b'), said(7, 68_000)]), [2_300, 5_700]);

  // Live: the clock goes on from where it stood, and is the server's, which the lists have too. (It counts anew from a
  // message sent into the work, and has what was waited in it.)
  const at = (entries, waited_ms, now) => live.turnSince({ entries, turnStart: 1, info: { id: 's', status: 'running', waited_ms, now } });
  const begun = [user(1, 1), call(2, 2_000, 'a')];
  assert.equal(at(begun, 270_000, { since: 272_000 }), 272_000);
  // An older server doesn't say.
  assert.equal(at(begun, undefined), 1);
  assert.equal(at(begun, 270_000), 270_001);
});

test('a drawn board the next message does not place is listed after what that message opens with', () => {
  const user = { kind: 'user', seq: 1, ts: 1, content: [{ type: 'text', text: 'Show the rainfall.' }] };
  const show = (args) => ({ kind: 'assistant', seq: 2, ts: 2, stop: 'tool_use', content: [{ type: 'tool_call', id: 'c1', name: 'whiteboard', arguments: { action: 'show', title: 'Rainfall', ...args } }] });
  const result = { kind: 'tool_result', seq: 3, ts: 3, call_id: 'c1', tool: 'whiteboard', is_error: false, content: [{ type: 'text', text: 'Made whiteboard wb_1.' }], details: { board: { id: 'wb_1', inline: true } } };
  const say = (text, call) => ({ kind: 'assistant', seq: 4, ts: 4, stop: call ? 'tool_use' : 'stop', content: [
    ...(text ? [{ type: 'text', text }] : []), ...(call ? [{ type: 'tool_call', id: 'c2', name: 'read', arguments: {} }] : []),
  ] });
  const html = { html: '<p>Rain by month</p>' };
  const order = (entries, running = false) => deriveItems(entries, new ItemCache(), running)
    .filter(i => ['board', 'text', 'narr', 'tool'].includes(i.k)).map(i => i.k);
  // Held back while the answer was written: it shows under what was read, not above it.
  assert.deepEqual(order([user, show(html), result, say('Here is the rainfall by month.')]), ['text', 'board']);
  assert.deepEqual(order([user, show(html), result, say('Reading the next file.', true)]), ['narr', 'board', 'tool']);
  // Placed by the message itself: its block shows it, the call's row stays where it was.
  assert.deepEqual(order([user, show(html), result, say('Here it is.\n\n```visual\nwb_1\n```\n\nDone.')]), ['board', 'text']);
  // Nothing was read meanwhile: the order of the work.
  assert.deepEqual(order([user, show(html), result], true), ['board']);
  assert.deepEqual(order([user, show(html), result, say('', true)]), ['board', 'tool']);
  // A picture or notes board is never held back, so it never moves.
  assert.deepEqual(order([user, show({ markdown: '# Rain' }), result, say('Here is the rainfall by month.')]), ['board', 'text']);
  // Made from a file the agent named, or shown again by its id: what it is, the result says.
  const made = (kind) => ({ ...result, details: { board: { ...result.details.board, kind } } });
  for (const args of [{ path: 'rain.stl' }, { id: 'wb_1' }]) {
    assert.deepEqual(order([user, show(args), made('html'), say('Here is the rainfall by month.')]), ['text', 'board']);
    assert.deepEqual(order([user, show(args), made('image'), say('Here is the rainfall by month.')]), ['board', 'text']);
  }
  // Shown already when another call's result came after its own: it stays where it is.
  const share = { kind: 'assistant', seq: 2, ts: 2, stop: 'tool_use', content: [
    { type: 'tool_call', id: 'c1', name: 'whiteboard', arguments: { action: 'show', title: 'Rainfall', ...html } },
    { type: 'tool_call', id: 'c3', name: 'read', arguments: {} },
  ] };
  const read = { kind: 'tool_result', seq: 3.2, ts: 3, call_id: 'c3', tool: 'read', is_error: false, content: [{ type: 'text', text: 'ok' }] };
  assert.deepEqual(order([user, share, result, read, say('Here is the rainfall by month.')]), ['board', 'tool', 'text']);
  assert.deepEqual(order([user, share, read, result, say('Here is the rainfall by month.')]), ['tool', 'text', 'board']);
  // Another message in between ends the wait.
  const notice = { kind: 'notice', seq: 3.5, ts: 3, level: 'info', text: 'Compacted.' };
  assert.deepEqual(order([user, show(html), result, notice, say('Here is the rainfall by month.')]), ['board', 'text']);
});
