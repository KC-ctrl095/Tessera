// What stays on the page of a turn at work and of an opened one (lib/workPage.ts), from real entries.
import assert from 'node:assert/strict';
import test from 'node:test';
import { page, transcript, turnAnswers } from './fixtures/transcript.mjs';

const { deriveItems, ItemCache } = transcript;
const { workPage } = page;
const user = (seq, text = 'Go.') => ({ kind: 'user', seq, ts: seq * 1000, content: [{ type: 'text', text }] });
const say = (seq, text, ...calls) => ({ kind: 'assistant', seq, ts: seq * 1000, stop: calls.length ? 'tool_use' : 'stop', content: [
  ...(text == null ? [] : [{ type: 'text', text }]),
  ...calls.map((c, i) => ({ type: 'tool_call', id: `c${seq}-${i}`, name: typeof c === 'string' ? c : c.name, arguments: typeof c === 'string' ? {} : c.arguments })),
] });
const result = (seq, of, n = 0) => ({ kind: 'tool_result', seq, ts: seq * 1000, call_id: `c${of}-${n}`, tool: 'read', content: [{ type: 'text', text: 'ok' }], is_error: false });
const long = 'The build fails because the lock file pins an old compiler. Three crates need the newer one, and the fourth only needs its feature flag removed. '.repeat(2).trim();
const cache = new ItemCache();
const derive = (entries, running) => deriveItems(entries, cache, running, { fold: true });
/** The page as the chat has it, with its newest turn at work or not (`kept`: it ended while its reader was away). */
const laidOut = (entries, running, task, kept) => {
  const items = derive(entries, running);
  return workPage(items, task, running, () => entries, running || kept ? items.findLast(it => it.k === 'fold')?.key : undefined);
};
const watched = (...args) => laidOut(...args).items;
const words = items => items.filter(it => it.k === 'text' || it.k === 'narr').map(it => it.entry.seq);

test('a finished fold needs an answer, not just a report, an artifact or stopped prose', () => {
  const reading = [user(1), say(2, null, 'read'), result(3, 2)];
  const report = say(4, 'Status so far:\n\nThe lock file is current.', 'bash');
  const work = [...reading, report, result(5, 4)];
  const finished = (entries, running = false) => page.WorkList.answered(derive(entries, running).find(it => it.k === 'fold'));
  assert.equal(finished(work), false);
  assert.equal(finished([...reading, say(4, null, 'share_file'), result(5, 4)]), false);
  for (const stop of ['aborted', 'error', 'length']) assert.equal(finished([...work, { ...say(6, long), stop }]), false);
  const complete = [...work, say(6, long)];
  assert.equal(finished(complete, true), false);
  assert.equal(finished(complete), true);
  const folded = derive(complete, false);
  assert.deepEqual(words(folded), [6]);
  assert.deepEqual(words(transcript.openFolds(folded, () => true)), [4, 6]);
});
test('the picnic answer is on the page alongside its bookkeeping follow-up before idle', () => {
  const { entries, answer } = turnAnswers.find(f => f.name === 'bookkeeping');
  for (const running of [true, false]) {
    const items = watched(entries, running);
    assert.deepEqual(items.filter(it => it.k === 'text' || it.k === 'narr').map(it => it.text), answer);
  }
  // Bookkeeping alone gives the turn no line: it would push the answer down, and up again at the end.
  const results = Object.fromEntries(entries.filter(e => e.kind === 'tool_result').map(e => [e.call_id, e]));
  assert.equal(page.begun(watched(entries, true).find(it => it.k === 'fold'), { results }), false);
  const work = [user(1), say(2, long, 'task'), result(3, 2), say(4, null, 'read')];
  assert.equal(page.begun(watched(work, true).find(it => it.k === 'fold'), { results: { 'c2-0': work[2] } }), true);
});

test('a plan has the line with it from the start: the first step after it moves nothing that was said', () => {
  const report = say(4, 'Status so far:\n\nThe first total matches.');
  const plans = [
    { name: 'task', arguments: { goal: 'Release', plan: ['Read', 'Edit'] } },
    { name: 'TodoWrite', arguments: { todos: [{ content: 'Read', status: 'in_progress' }, { content: 'Edit', status: 'pending' }] } },
  ];
  for (const plan of plans) {
    const entries = [user(1), say(2, null, plan), result(3, 2), { ...report, stop: 'tool_use' }];
    const { rows } = drawn(entries, true, { open: false });
    assert.deepEqual(rows.map(it => it.k), ['user', 'fold', 'text'], plan.name);
    // What was noted about it is bookkeeping: the turn has no line for that.
    const noted = [user(1), say(2, null, { name: 'task', arguments: { add_notes: ['Checked both totals'] } }), result(3, 2), { ...report, stop: 'tool_use' }];
    assert.equal(drawn(noted, true, { open: false }).rows.at(-1).key.endsWith(':now'), true);
  }
});

test('restored replies do not repeat a verification or show a discarded lead-in', () => {
  for (const name of ['judge-11', 'judge-14', 'judge-5']) {
    const { entries, parts } = turnAnswers.find(f => f.name === name);
    for (const running of [true, false]) {
      // Its last message still calls a tool: while the turn runs that is a note between two steps, for
      // the place under the line. Once the turn has ended there, it is all the reply there is.
      const between = running && name === 'judge-14';
      assert.deepEqual(words(watched(entries, running)), between ? [] : parts.map(([seq]) => seq), name);
    }
  }
});

test('an answer said in the same message as the last call stays on the page when the turn ends', () => {
  const entries = [user(1), say(2, 'Looking at the lock file.', 'read'), result(3, 2), say(4, long, 'bash'), result(5, 4), say(6, '')];
  // The tool is still running. Neither committing it nor waiting for a result withdraws prose.
  for (const n of [4, 5]) assert.deepEqual(words(watched(entries.slice(0, n), true)), [4]);
  const done = derive(entries, false);
  assert.deepEqual(words(done), [4], 'the folded turn selects it as the answer');
  assert.deepEqual(words(watched(entries, false)), [4], 'and the turn watched live shows it too');
  // Stopped during that last call: what was said is still the answer.
  const stopped = [...entries.slice(0, 4), { ...say(4, long, 'bash'), stop: 'aborted' }].filter((e, i) => i !== 3);
  assert.deepEqual(words(watched(stopped, false)), [4]);
});

test('an ongoing step keeps a plain progress note in its slot even if it wraps over two lines', () => {
  const start = { name: 'task', arguments: { plan: ['Check'], update: { index: 1, status: 'in_progress' } } };
  const note = 'The last job timed out so I am checking the remaining files against the cached dependencies. '.repeat(3);
  const entries = [user(1), say(2, null, start), result(3, 2), say(4, note, 'bash'), result(5, 4), say(6, long)];
  assert.deepEqual(words(watched(entries.slice(0, 5), true)), []);
  assert.deepEqual(words(watched(entries, false)), [6]);
  assert.equal(transcript.turnText(entries, 1, 6), long);
});

test('prose before a real call survives another full answer, copy and a fresh history', () => {
  const first = 'This is the first result.\n\nHere is the evidence.';
  const entries = [user(1), say(2, first, 'bash'), result(3, 2), say(4, long)];
  assert.deepEqual(words(watched(entries.slice(0, 2), true)), [2]);
  assert.deepEqual(words(watched(entries, false)), [2, 4]);
  const saved = structuredClone(entries);
  assert.deepEqual(words(deriveItems(saved, new ItemCache(), false, { fold: true })), [2, 4]);
  assert.equal(transcript.turnText(saved, 1, 4), [first, long].join('\n\n'));
});

test('a short closing line does not stand in for the answer said before a ledger update', () => {
  const tick = { name: 'task', arguments: { update: [{ index: 1, status: 'done' }] } };
  const entries = [user(1), say(2, 'Reading.', 'read'), result(3, 2), say(4, long, tick), result(5, 4), say(6, 'All done.')];
  assert.deepEqual(words(derive(entries, false)), [4, 6]);
  assert.deepEqual(words(watched(entries, false)), [4, 6]);
  // A full reply that only ticks the plan was written for the person: it is on the page from the
  // moment its message is committed, through the tick and the closing line, the same item.
  const during = watched(entries.slice(0, 5), true), answer = during.find(it => it.k === 'narr');
  assert.equal(answer?.entry.seq, 4);
  assert.equal(watched(entries, false).find(it => it.k === 'narr'), answer);
  // The closing line is the same reply going on: it stands where the reply stands, before and after it.
  const after = es => laidOut(es, true).after;
  assert.equal(after(entries.slice(0, 5)), '');
  assert.equal(after(entries), '');
  // Real work after it: what comes next stands under it, also once the calls have become one row (a finished run of two).
  const on = [...entries.slice(0, 5), say(6, 'One more check.', 'bash', 'bash')];
  assert.equal(after(on), answer.key);
  assert.equal(after([...on, result(7, 6), result(8, 6, 1)]), answer.key);
  // It looks like the answer it was read as, not like a note on the way.
  const { rows, told } = drawn(on, true, { open: false });
  assert.equal(told.get(answer.key), undefined);
  assert.deepEqual(rows.filter(it => it.k === 'narr' || it.k === 'text').map(it => [it.entry.seq, told.get(it.key)]), [[4, undefined], [6, 'note']]);
});

test('a turn that ended while its reader was away keeps what it had said on the way', () => {
  const report = 'Status so far:\n\nThe lock file is current.';
  const entries = [user(1), say(2, 'Reading.', 'read'), result(3, 2), say(4, report, 'bash'), result(5, 4), say(6, long)];
  const said = ({ rows, told }) => rows.filter(it => it.k === 'text' || it.k === 'narr').map(it => [it.entry.seq, told.get(it.key)]);
  const work = drawn(entries.slice(0, 5), true, { open: false }), kept = drawn(entries, false, { open: false, kept: true });
  assert.deepEqual(said(work), [[4, 'report']]);
  assert.deepEqual(said(kept), [[4, 'report'], [6, undefined]]);
  // The same row, not another one with the same words, and it can still be opened.
  assert.equal(kept.rows.find(it => it.entry?.seq === 4), work.rows.find(it => it.entry?.seq === 4));
  assert.deepEqual(said(drawn(entries, false, { kept: true })), [[2, 'said'], [4, 'said'], [6, undefined]]);
  // Nobody away: one line and the answer.
  assert.deepEqual(said(drawn(entries, false, { open: false })), [[6, undefined]]);
});

/** The rows of the page with every turn opened, or closed (`open: false`). */
function drawn(entries, running, { open = true, fits = 8, reveal, list = new page.WorkList(), task, kept } = {}) {
  const results = Object.fromEntries(entries.filter(e => e.kind === 'tool_result').map(e => [e.call_id, e]));
  const session = { entries, results }, layout = laidOut(entries, running, task, kept);
  const begun = () => page.begun(layout.items.findLast(it => it.k === 'fold'), session);
  return { ...list.draw(layout, session, () => open, () => fits, begun, reveal, kept && layout.items.findLast(it => it.k === 'fold').key), list };
}
/** The rows of a turn opened by the reader: what stands for each, in order. */
const opened = (...args) => {
  const at = drawn(...args);
  return { ...at, words: at.rows.flatMap(row => row.k === 'work' ? (d => ['earlier' in d ? `${d.earlier} earlier` : 'more' in d ? `${d.more} more` : 'now'])(at.details.get(row.key)) : row.k === 'fold' || row.k === 'user' || row.k === 'turn' ? [] : [row.k === 'tool' ? row.call.arguments.path : row.text]) };
};
const reads = n => [user(1), ...Array.from({ length: n }, (_, i) => [say(2 + i * 2, null, { name: 'read', arguments: { path: `f${i}` } }), result(3 + i * 2, 2 + i * 2)]).flat()];

test('an opened turn at work starts with what the view has room for, and the rest is one tap away', () => {
  const list = new page.WorkList();
  const first = opened(reads(20), true, { list });
  assert.deepEqual(first.words, ['12 earlier', ...Array.from({ length: 8 }, (_, i) => `f${12 + i}`)]);
  // The rows that are there never leave while it goes on: the list only grows at its end.
  assert.deepEqual(opened(reads(23), true, { list }).words, ['12 earlier', ...Array.from({ length: 11 }, (_, i) => `f${12 + i}`)]);
  first.details.values().next().value.show();
  assert.deepEqual(opened(reads(23), true, { list }).words, Array.from({ length: 23 }, (_, i) => `f${i}`));
  // One or two more than fit are not worth a tap, and a finished turn is read from its beginning.
  assert.equal(opened(reads(11), true).words[0], 'f0');
  assert.equal(opened([...reads(40), say(90, long)], false).words[0], 'f0');
  const list80 = new page.WorkList(), done80 = [...reads(80), say(190, long)];
  const finished = opened(done80, false, { list: list80 });
  assert.deepEqual(finished.words, [...Array.from({ length: 60 }, (_, i) => `f${i}`), '20 more', long]);
  finished.details.values().next().value.show();
  assert.deepEqual(opened(done80, false, { list: list80 }).words, [...Array.from({ length: 80 }, (_, i) => `f${i}`), long]);
  // At work again after it had finished: what it does now is in the list.
  const again = new page.WorkList();
  assert.equal(opened(done80, false, { list: again }).words.at(-2), '20 more');
  assert.ok(!opened(reads(82), true, { list: again }).words.some(w => / (more|earlier)$/.test(w)));
});

test('the messages of an opened long turn stay between their steps: what is left out is left out in order', () => {
  // A paragraph after every fifth step, long enough to stand on the page of the closed turn as well.
  const talk = (n, end) => [user(1), ...Array.from({ length: n }, (_, i) => [
    say(2 + i * 2, i % 5 ? null : `Part ${i / 5}. ${long}`, { name: 'read', arguments: { path: `f${i}` } }), result(3 + i * 2, 2 + i * 2),
  ]).flat(), ...(end ? [say(2 + n * 2, `The end. ${long}`)] : [])];
  const short = drawn => drawn.words.map(w => w.replace(/^(Part \d+|The end)\..*$/s, '$1'));
  const rows = (from, to) => Array.from({ length: to - from }, (_, i) => [...((from + i) % 5 ? [] : [`Part ${(from + i) / 5}`]), `f${from + i}`]).flat();
  const list = new page.WorkList();
  // The turn's line is over all of it, whatever came first, and a message that is left out isn't on the page.
  const running = opened(talk(40), true, { list, fits: 8 });
  assert.deepEqual(short(running), ['40 earlier', ...rows(0, 40).slice(40)]);
  assert.equal(running.rows.findIndex(row => row.k === 'fold'), 1);
  running.details.values().next().value.show();
  assert.deepEqual(short(opened(talk(40), true, { list })), rows(0, 40));
  // Finished, it is read from its beginning, and its answer stands at the end whatever is left out.
  const done = opened(talk(120, true), false);
  assert.deepEqual(short(done), [...rows(0, 120).slice(0, 60), '84 more', 'The end']);
  // A search that opens the turn shows it around the place it found, in an open one the list goes on as far as that.
  assert.deepEqual(short(opened(talk(120, true), false, { reveal: 2 + 100 * 2 })), ['110 earlier', ...rows(0, 120).slice(110), 'The end']);
  assert.deepEqual(short(opened(talk(120, true), false, { reveal: 2 + 100 * 2, list: done.list })), [...rows(0, 120).slice(0, 130), '14 more', 'The end']);
  assert.deepEqual(short(opened(talk(120), true, { reveal: 2 + 50 * 2 })), ['50 earlier', ...rows(0, 120).slice(50)]);
});

test('hundreds of rows come in a portion a tap, and the line says how many there are', () => {
  const show = (entries, running, list) => {
    const at = opened(entries, running, { list }), line = [...at.details.values()][0];
    line?.show();
    return [at.words.length - (line ? 1 : 0), line && [line.next, line.earlier ?? line.more]];
  };
  const steps = (entries, running) => { const list = new page.WorkList(); return Array.from({ length: 5 }, () => show(entries, running, list)); };
  assert.deepEqual(steps(reads(400), true), [[8, [120, 392]], [128, [120, 272]], [248, [120, 152]], [368, [32, 32]], [400, undefined]]);
  // Hardly more than a portion comes in one go. (The answer is a row of its own.)
  assert.deepEqual(steps([...reads(303), say(900, long)], false), [[61, [120, 243]], [181, [123, 123]], [304, undefined], [304, undefined], [304, undefined]]);
});

test('what was made for the reader stays on the page whatever a long opened turn leaves out', () => {
  const entries = reads(30);
  entries[11] = say(entries[11].seq, null, { name: 'share_file', arguments: { path: 'plan.pdf' } });
  const drawn = opened(entries, true, { fits: 8 });
  assert.equal(drawn.rows.findIndex(row => row.k === 'file'), drawn.rows.findIndex(row => row.k === 'fold') + 1);
  assert.deepEqual(drawn.words.slice(1, 3), ['21 earlier', 'f22']);
});

test('a row at the edge of what is shown can go quiet or become the answer: the rest does not come in at once', () => {
  const list = new page.WorkList(), entries = reads(20);
  assert.equal(opened(entries, true, { list }).words[0], '12 earlier');
  // The step the list begins with turns out to be bookkeeping.
  const quiet = structuredClone(entries), edge = quiet.find(e => e.kind === 'assistant' && e.content[0].arguments.path === 'f12');
  edge.content[0].name = 'ToolSearch';
  assert.deepEqual(opened(quiet, true, { list }).words.slice(0, 2), ['12 earlier', 'f13']);
});

test('a turn whose beginning is not loaded keeps its name while it goes on, ends and gets older history', () => {
  const all = [...reads(100), say(300, long)];
  const part = (from, to, running) => deriveItems(all.slice(from, to), new ItemCache(), running, { fold: true, headless: from > 0 }).find(it => it.k === 'fold');
  // Loaded from a call or from the result of one that is not.
  for (const from of [121, 122]) {
    const key = part(from, 170, true).key;
    assert.equal(part(from, 180, true).key, key);
    assert.equal(part(from, undefined, false).key, key);
  }
  // Once more of it arrives, what was open stays open, and as far as it was.
  const list = new page.WorkList();
  let open = new Set();
  const signal = [() => open, next => { open = next; }];
  const draw = from => {
    const entries = all.slice(from), items = deriveItems(entries, new ItemCache(), false, { fold: true, headless: from > 0 });
    list.rename(items, signal);
    const results = Object.fromEntries(entries.filter(e => e.kind === 'tool_result').map(e => [e.call_id, e]));
    const { rows, details } = list.draw(workPage(items, undefined, false, () => entries), { entries, results }, key => open.has(key), () => 8, () => true);
    return { fold: items.find(it => it.k === 'fold'), steps: rows.flatMap(row => row.k === 'tool' ? [row.call.arguments.path] : row.k === 'work' ? [Object.values(details.get(row.key))[0]] : []) };
  };
  for (const from of [61, 62]) {
    open = new Set([draw(from).fold.key, `plan:${draw(from).fold.key}`]);
    const before = draw(from).steps;
    assert.equal(before.at(-1), 10);
    for (const older of [31, 12, 0]) {
      const { fold, steps } = draw(older);
      assert.deepEqual([...open].sort(), [fold.key, `plan:${fold.key}`]);
      assert.deepEqual(steps.slice(-before.length + 1), before.slice(1), 'the rows that were there still are');
    }
  }
  // Another turn's line is none of its business.
  open = new Set(['fold:u:7@7000']);
  draw(61);
  assert.deepEqual([...open], ['fold:u:7@7000']);
});

test('a search shows an opened turn as far back as the place it found', () => {
  const list = new page.WorkList();
  assert.equal(opened(reads(20), true, { list }).words[0], '12 earlier');
  assert.equal(opened(reads(20), true, { list, reveal: 36 }).words[0], '12 earlier', 'it is on the page already');
  assert.equal(opened(reads(20), true, { list, reveal: 6 }).words[0], 'f0');
  const far = [...reads(80), say(190, long)];
  assert.equal(opened(far, false, { reveal: 20 }).words.at(-2), '20 more', 'on the page already');
  assert.deepEqual(opened(far, false, { reveal: 150 }).words, ['64 earlier', ...Array.from({ length: 16 }, (_, i) => `f${64 + i}`), long]);
});

test('an opened turn has everything it said and did in order; closed, its latest words', () => {
  const entries = [user(1), say(2, 'I look.', 'read'), result(3, 2), { ...say(4, null, 'bash'), content: [{ type: 'thinking', text: 'Second.' }, { type: 'tool_call', id: 'c4-0', name: 'bash', arguments: { path: 'run' } }] }, result(5, 4), say(6, 'I fix.', { name: 'edit', arguments: { path: 'a.ts' } }), result(7, 6)];
  const open = opened(entries, true);
  assert.deepEqual(open.words, ['I look.', undefined, 'Second.', 'run', 'I fix.', 'a.ts']);
  assert.deepEqual([...open.told.values()], ['said', 'step', 'step', 'step', 'said', 'step']);
  // Closed, those words are the last thing under the line: where the answer will stand.
  const closed = drawn(entries, true, { open: false });
  assert.deepEqual(closed.rows.map(row => row.k === 'narr' ? row.text : row.k), ['user', 'fold', 'I fix.']);
  assert.deepEqual([...closed.told.values()], ['note']);
  // The answer takes their place, and they are found in the opened turn.
  const ended = [...entries, say(8, long)];
  assert.deepEqual(drawn(ended, false, { open: false }).rows.map(row => row.text ?? row.k), ['user', 'fold', long, 'turn']);
  assert.deepEqual(opened(ended, false).words, [...open.words, long]);
});

test('what is on the page when a turn ends is what is there when the chat is opened again', () => {
  // (A long one that was opened at work shows its end, one opened later its beginning.)
  const rows = (es, running, open) => drawn(es, running, { open, fits: 60 }).rows.filter(row => row.k !== 'turn' && row.k !== 'speaker');
  let seen = 0;
  for (const { name, entries } of turnAnswers) {
    // Replies kept before their end was noted (no `stop`) are never watched live.
    if (entries.findLast(e => e.kind === 'assistant')?.stop !== 'stop' || entries.some(e => e.kind === 'assistant' && !e.stop)) continue;
    for (const open of [false, true]) {
      const stored = rows(structuredClone(entries), false, open);
      // (That the agent is at work is said while it is, and a plain answer has no line over it once it is there.)
      const live = rows(entries, true, open).filter(row => !row.key.endsWith(':now') && (row.k !== 'fold' || stored.some(r => r.k === 'fold')));
      if (stored.length > 60) continue;
      seen++;
      assert.deepEqual(live.map(row => row.key), stored.map(row => row.key), `${name}, ${open ? 'opened' : 'closed'}`);
    }
  }
  assert.ok(seen > 20, `${seen} pages compared`);
});

test('a turn that has done nothing yet says that the agent is at work, one with a step does not say it twice', () => {
  assert.deepEqual(opened([user(1)], true).words, ['now']);
  assert.deepEqual(opened([user(1), say(2, null, 'ToolSearch')], true).words, ['now']);
  assert.deepEqual(opened([user(1), say(2, null, { name: 'read', arguments: { path: 'a' } })], true).words, ['a']);
});

test('a helper is listed once: under the step that started it, not again as a report', () => {
  const report = { kind: 'user', seq: 4, ts: 4000, author: 'subagent:s-9', content: [{ type: 'text', text: '[Subagent “Notes” (s-9) finished]\n\nThree notes.' }] };
  const started = (id, details) => ({ ...result(3, 2), call_id: id, tool: 'agent', details });
  const entries = known => [user(1), say(2, null, { name: 'agent', arguments: { path: 'helpers' } }), started('c2-0', known ? { subagents: [{ session_id: 's-9' }] } : {}), report, say(5, 'Done.')];
  const reports = known => opened(entries(known), false).rows.filter(row => row.k === 'report' || row.k === 'reports').length;
  assert.equal(reports(true), 0);
  // One whose start isn't loaded keeps its own row.
  assert.equal(reports(false), 1);
});

test('rows of several lines can be left out until the rest fits, never down to too few', () => {
  const list = new page.WorkList(), key = derive(reads(20), true).find(it => it.k === 'fold').key;
  const words = () => opened(reads(20), true, { list }).words;
  assert.equal(words()[0], '12 earlier');
  assert.equal(list.shorter(key, 2), true);
  assert.deepEqual(words().slice(0, 2), ['14 earlier', 'f14']);
  assert.equal(list.shorter('fold:another', 1), false);
  assert.equal(words()[0], '14 earlier');
  // However many would have to go for the rest to fit: the last four stay, what is going on now with them.
  assert.equal(list.shorter(key, 30), true);
  assert.deepEqual(words(), ['16 earlier', 'f16', 'f17', 'f18', 'f19']);
  assert.equal(list.shorter(key, 1), false);
  assert.equal(words()[0], '16 earlier');
  // One or two rows are not worth a tap: the first that are left out are as many as are, then it ends.
  const all = new page.WorkList();
  assert.equal(opened(reads(8), true, { list: all }).words.length, 8);
  assert.equal(all.shorter(key, 0), true);
  assert.deepEqual(opened(reads(8), true, { list: all }).words, ['4 earlier', 'f4', 'f5', 'f6', 'f7']);
  assert.equal(all.shorter(key, 0), false);
  assert.equal(all.shorter(key, 1), false);
});

test('bookkeeping makes no row, not even for the moment it runs', () => {
  const entries = [user(1), say(2, 'I look.', 'ToolSearch')];
  assert.deepEqual(opened(entries, true).words, ['I look.']);
});

test('a turn first seen between two steps has a note there, not an answer', () => {
  const entries = [user(1), say(2, 'I look.', 'bash'), result(3, 2), say(4, 'Now the whole set.', 'bash'), result(5, 4)];
  assert.deepEqual(words(watched(entries, true)), []);
});

for (const [name, args, kind] of [['browser', { action: 'show' }, 'board'], ['share_file', { path: 'summary' }, 'file'], ['note', { action: 'create' }, 'note']]) {
  test(`${kind} calls separate a report from the reply even when drawn as cards`, () => {
    const entries = [user(1), say(2, 'Status so far:\n\n' + long, { name, arguments: args }), result(3, 2), say(4, long)];
    for (const n of [2, 3, 4]) {
      const { items, after } = laidOut(entries.slice(0, n), true), fold = items.find(it => it.k === 'fold');
      assert.ok(fold.shown.some(it => it.k === kind));
      // What it writes next stands under the report.
      assert.equal(after, fold.shown.find(it => it.k === 'narr').key);
    }
  });
}
test('a note before a full answer stays a note: nothing is put above an answer being read', () => {
  const tick = { name: 'task', arguments: { update: [{ index: 1, status: 'done' }] } };
  const entries = [user(1), say(2, 'Reading.', 'read'), result(3, 2), say(4, 'Writing the summary now.', tick), result(5, 4), say(6, long)];
  assert.deepEqual(words(watched(entries, false)), [6]);
  // A short answer keeps its place too: the note above it shows on reopening only.
  const brief = [...entries.slice(0, 5), say(6, 'Nothing needs to change.')];
  assert.deepEqual(words(watched(brief, false)), [6]);
});

test('a report in a turn without a plan stays the row it was when the work goes on', () => {
  const report = 'The first three checks passed:\n\n- Lint\n- Format\n- Licences';
  const entries = [user(1), say(2, 'Starting.', 'bash'), result(3, 2), say(4, report), say(5, 'Now the slow ones.', 'bash'), result(6, 5), say(7, long)];
  const at = n => watched(entries.slice(0, n), n < entries.length);
  const first = at(4), text = first.find(it => it.k === 'text');
  assert.equal(text?.entry.seq, 4);
  for (const n of [5, 6, 7]) {
    const page = at(n);
    // The same item at the same place: after the turn's line, before what came later.
    assert.equal(page.find(it => it.k === 'text'), text, `after entry ${n}`);
    assert.ok(page.findIndex(it => it.k === 'fold') < page.indexOf(text));
    assert.ok(!page.find(it => it.k === 'fold').shown.length || page.find(it => it.k === 'fold').shown.includes(text));
  }
  assert.deepEqual(words(at(7)), [4, 7]);
});

test('an active legacy goal with no owner follows the conversation once, a finished or cleared one does not', () => {
  const entries = [user(1), say(2, 'Reading.', 'read'), result(3, 2), say(4, 'Here.'), user(5), say(6, 'Four.')];
  const items = derive(entries, false);
  const show = ledger => workPage(items, ledger, false, () => entries);
  const goal = 'Keep work state through compaction';
  for (const task of [{ goal }, { goal, plan: [{ text: 'Read', status: 'in_progress' }] }]) {
    const active = show(task);
    assert.equal(active.goal?.goal, goal);
    assert.equal(active.items.at(-1).key, active.home);
    assert.deepEqual(active.items.slice(0, -1), items);
    assert.equal(active.items.filter(it => it.key === active.home).length, 1);
  }
  for (const task of [{ goal: '' }, { goal, plan: [{ text: 'Read', status: 'done' }] }]) {
    assert.deepEqual(show(task).items, items);
    assert.equal(show(task).home, undefined);
  }
});

test('a plan left unfinished stays with the turn that last changed it', () => {
  const plan = { name: 'task', arguments: { goal: 'Ship', plan: ['Read', 'Edit'], update: [{ index: 1, status: 'in_progress' }] } };
  const task = { goal: 'Ship', plan: [{ text: 'Read', status: 'in_progress' }, { text: 'Edit', status: 'pending' }], updated_at: 2500 };
  const stopped = [user(1), say(2, 'Planning.', plan), result(3, 2), { kind: 'notice', seq: 4, ts: 4000, level: 'info', text: 'Stopped.' }];
  const unrelated = [...stopped, user(5, 'What is two plus two?'), say(6, 'Four.')];
  const layout = (entries, running, ledger = task) => {
    const items = derive(entries, running);
    return { items, ...workPage(items, ledger, running, () => entries, items.findLast(it => it.k === 'fold')?.key) };
  };
  const one = layout(stopped, false);
  assert.equal(one.home, one.items.find(it => it.k === 'fold').key);
  // The next question is about something else: its answer does not carry the old goal.
  const two = layout(unrelated, false);
  const asked = two.items.findLastIndex(it => it.k === 'user');
  assert.equal(two.home, one.home);
  assert.ok(two.items.findIndex(it => it.key === two.home) < asked);
  assert.ok(!two.items.slice(asked).some(it => it.k === 'fold'), 'no plan line is made for the new answer');
  // Taken up again: the plan is the newest turn's from the moment that turn changes it.
  const resumed = [...stopped, user(5, 'Go on.'), say(6, 'Editing.', { name: 'task', arguments: { update: [{ index: 1, status: 'done' }] } })];
  const three = layout(resumed, true, { ...task, updated_at: 6500 });
  assert.equal(three.home, three.items.findLast(it => it.k === 'fold').key);
  assert.ok(three.items.findIndex(it => it.key === three.home) > three.items.findLastIndex(it => it.k === 'user'));
  // A server that gives the ledger no time: the calls in the loaded history say which turn it was.
  const untimed = { ...task, updated_at: 0 };
  assert.equal(layout(unrelated, false, untimed).home, one.home);
  assert.equal(layout(resumed, true, untimed).home, three.home);
  // Nothing loaded changed it. Show it separately, never as this question's plan.
  const later = [user(5, 'And now?'), say(6, 'Still reading.', 'read')];
  const kept = layout(later, true, untimed);
  assert.equal(kept.items.at(-1).key, kept.home);
  assert.notEqual(kept.home, kept.items.find(it => it.k === 'fold').key);
  const tied = { ...task, updated_at: unrelated[4].ts };
  assert.equal(layout(unrelated, false, tied).home, one.home, 'a matching timestamp does not beat the recorded call');
  assert.equal(layout(resumed, true, tied).home, three.home, 'a matching timestamp with a newer call belongs to the resumed turn');
  assert.equal(layout(later, true, tied).home, kept.home, 'no call loaded and no clear timestamp');
  // Asked for by name (/goal): shown with the newest turn even when that turn did not touch it.
  const again = derive(unrelated, false);
  const adopted = workPage(again, task, false, () => unrelated, undefined, true);
  assert.ok(adopted.items.findIndex(it => it.key === adopted.home) > again.findLastIndex(it => it.k === 'user'));
});

test('a goal belongs to the turn its message started, and has no line of its own before there is a plan', () => {
  const goal = { ...user(5, '[The user set the goal for this session]\nLabel all photos') };
  // Noted a moment before its message was written down.
  const ledger = (plan = []) => ({ goal: 'Label all photos', plan, updated_at: 4900 });
  const before = [user(1), say(2, null, 'read'), result(3, 2), say(4, 'Done.')];
  const lay = (entries, task, adopt = false, running = false) => workPage(derive(entries, running), task, running, () => entries, undefined, adopt);
  const talked = [...before, goal, say(6, 'Which year first?')];
  assert.equal(lay(talked, ledger()).home, undefined, 'its message says all there is');
  const asked = lay(talked, ledger(), true);
  assert.deepEqual(asked.items.slice(asked.items.findIndex(it => it.entry === goal)).map(it => it.k).slice(0, 2), ['user', 'fold'], '/goal alone shows it under that message');
  const worked = [...before, goal, say(6, null, 'read'), result(7, 6), say(8, 'Two of five.')];
  const withPlan = lay(worked, ledger([{ text: 'Sort', status: 'done' }, { text: 'Label', status: 'pending' }]));
  const at = withPlan.items.findIndex(it => it.key === withPlan.home);
  assert.ok(at > withPlan.items.findIndex(it => it.entry === goal), 'its plan stands with the turn it started');
  assert.ok(withPlan.items[at].body.length, '…in that turn\'s own line');
});
