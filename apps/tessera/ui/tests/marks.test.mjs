// What stands in a message where a password was (src/lib/marks.ts), read from the server's notices
// (crates/core/src/engine/security.rs `listed_notice`, `ASK_PREFIX`, `settle_card`).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/marks.ts', import.meta.url), 'utf8');
const built = { exports: {} };
new Function('module', 'exports', 'require', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
  built, built.exports, () => ({ typedText: (parts) => parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n') }),
);
const { END, inWords, markFor, marksOf, marksReader, saidByMarks, sameMarks, savedSecrets } = built.exports;

const says = (text, more = {}) => ({ kind: 'user', content: [{ type: 'text', text }], ...more });
const note = (text, level = 'info') => ({ kind: 'notice', level, text });
/** The words of `text` as a person reads them in a chat with these entries. */
const read = (entries, text, queued = []) => {
  const marks = marksOf(entries, queued);
  return inWords(text, (v) => marks.get(v)).map((w) => typeof w === 'string' ? w : `[${w.what}${END[w.how]}]`).join('');
};

const SAVED = note('Saved to Passwords & keys: ROUTER (Router password), GATE_CODE (Gate code). They were taken out of your message; the agent uses them as $ROUTER_PASSWORD, $GATE_CODE without seeing the value.');
const KEPT = note('Kept for this chat only: NAS (NAS password). It was taken out of your message; the agent uses it as $NAS_PASSWORD without seeing the value.');
const ASK = note('Save to Passwords & keys? NAS (NAS password) was taken out of your message and is kept for this chat only until you decide; the agent uses it as $NAS_PASSWORD without seeing the value.');

test('a mark says what it was and where it went', () => {
  const words = 'The router is $ROUTER_PASSWORD and the gate $GATE_CODE.';
  assert.equal(read([says(words), SAVED], words), 'The router is [Router password, saved] and the gate [Gate code, saved].');
  assert.equal(read([KEPT], 'NAS: $NAS_PASSWORD'), 'NAS: [NAS password, only in this chat]');
  assert.equal(read([ASK], 'NAS: $NAS_PASSWORD'), 'NAS: [NAS password]');
  assert.equal(read([], 'NAS: [removed: NAS password], [a stored secret]'), 'NAS: [NAS password, removed], [Saved password, left out]');
  assert.equal(read([note('Forgot NAS (NAS password): it was taken out of your message and isn\'t kept anywhere.')], 'NAS: $NAS_PASSWORD'), 'NAS: [NAS password, deleted]');
});

test('what the person wrote themselves stays: a variable nobody took out, a dollar sign', () => {
  for (const text of ['echo $PATH and $HOME', 'It costs $5, or US$ 5', 'const [a] = $FOO']) assert.equal(read([SAVED], text), text);
});

test('a value typed again: its title from the notice, what was said before from there', () => {
  const again = note('Your message held the stored secrets $ROUTER_PASSWORD (Router (upstairs), the new one), $GITHUB_TOKEN; the agent got the name instead.');
  assert.equal(read([again], '$ROUTER_PASSWORD $GITHUB_TOKEN'), '[Router (upstairs), the new one, saved] [Github token, saved]');
  assert.equal(read([KEPT, note('Your message held the stored secret $NAS_PASSWORD (NAS password); the agent got the name instead.')], '$NAS_PASSWORD'), '[NAS password, only in this chat]');
  // Notices from before titles were in them.
  const old = savedSecrets(note('Your message held the stored secret $OPENAI_API_KEY; the agent got the name instead.'));
  assert.deepEqual([old.how, old.vars, old.what], ['known', ['OPENAI_API_KEY'], '']);
});

test('names start as names do', () => {
  const kept = (what) => note(`Kept for this chat only: X (${what}). It was taken out of your message; the agent uses it as $X without seeing the value.`);
  for (const [what, shown] of [['one-time code', 'One-time code'], ['private key', 'Private key'], ['npm token', 'npm token'], ['xAI API key', 'xAI API key'], ['OpenRouter API key', 'OpenRouter API key'], ['Gäste-WLAN password', 'Gäste-WLAN password']]) {
    assert.equal(read([kept(what)], '$X'), `[${shown}, only in this chat]`);
  }
});

test('the notice is needed only where no mark stands in the chat', () => {
  const said = (notice, entries, queued = []) => {
    const marks = marksOf([...entries, notice], queued);
    return saidByMarks(notice, (v) => marks.get(v));
  };
  const both = says('The router is $ROUTER_PASSWORD, the gate $GATE_CODE');
  assert.ok(said(SAVED, [both]));
  assert.ok(!said(SAVED, [says('Only $ROUTER_PASSWORD')]), 'one of them has no mark');
  assert.ok(!said(SAVED, [says(both.content[0].text, { author: 'goal' })]), 'a goal is no message of theirs');
  assert.ok(said(SAVED, [says('$ROUTER_PASSWORD')], [{ text: 'it is $GATE_CODE' }]), 'one that waits counts');
  assert.ok(said(KEPT, [says('$NAS_PASSWORD')]));
  assert.ok(!said(ASK, [says('$NAS_PASSWORD')]), 'the question is asked');
  assert.ok(said(note("Forgot NAS (NAS password): it was taken out of your message and isn't kept anywhere."), [says('$NAS_PASSWORD')]));
  const agent = note('Saved to Passwords & keys: NAS (login). It was taken out of the conversation; the agent uses it as $NAS_PASSWORD without seeing the value.');
  assert.ok(!said(agent, [says('$NAS_PASSWORD')]), 'what the agent did is news');
  assert.ok(!said(note('Kept 2 files'), [both]) && !said(note('Took Router password out of your message', 'warning'), [both]));
  assert.ok(sameMarks(marksOf([SAVED], []), marksOf([SAVED], [])));
  assert.ok(!sameMarks(marksOf([SAVED], []), marksOf([says('$GATE_CODE'), SAVED], [])));
  assert.ok(!sameMarks(marksOf([KEPT], []), marksOf([ASK], [])));
});

test('a message that left has the marks it had on its way', () => {
  const words = ['The door is ', { what: 'Door code' }, ' (or $5?), the gate ', { what: 'Gate code' }, ', the rest ', { what: 'Lamp PIN' }];
  const text = 'The door is $DOOR_CODE (or $5?), the gate $GATE_CODE, the rest [removed: Lamp PIN]';
  assert.deepEqual(['DOOR_CODE', 'GATE_CODE', 'NAS'].map((name) => markFor(words, text, name)?.what), ['Door code', 'Gate code', undefined]);
  // The server took out more than the device could know of: its notice tells of those.
  assert.equal(markFor(words, text.replace('the rest', '$NAS_PASSWORD'), 'GATE_CODE'), undefined);
  const many = Array.from({ length: 60 }, () => ['\npassword: ', { what: 'Password' }]).flat();
  const made = many.map((w) => typeof w === 'string' ? w : '$LOGIN_PASSWORD').join('');
  const read = (text) => runInNewContext('markFor(many, text, name)', { markFor, many, text, name: 'LOGIN_PASSWORD' }, { timeout: 5000 });
  assert.equal(read(made), many[1]);
  assert.equal(read(`${made} and $NAS_PASSWORD`), undefined);
});

test('one more entry does not read the ones before it again', () => {
  let words = 0;
  const watched = (e) => new Proxy(e, { get: (it, key) => { if (key === 'text' || key === 'content') words++; return it[key]; } });
  const chat = [watched(says('The gate is $GATE_CODE, the router $ROUTER_PASSWORD')), watched(SAVED)];
  marksOf(chat, []);
  const once = words;
  const marks = marksOf([...chat, says('And the lamp?')], []);
  assert.ok(once > 0 && marks.get('GATE_CODE').said);
  assert.equal(words, once);
});

test('a chat on screen reads only the entry that arrives, and says the same as the whole chat', () => {
  let looks = 0;
  const watched = (e) => new Proxy(e, { get: (it, key) => { looks++; return it[key]; } });
  const work = Array.from({ length: 500 }, (_, i) => watched({ kind: i % 2 ? 'tool_result' : 'assistant', content: [] }));
  const chat = [watched(says('The gate is $GATE_CODE')), watched(SAVED), ...work], read = marksReader();
  const same = (entries, version, id = 'a', queued = []) => {
    const marks = read(entries, version, queued, id);
    assert.ok(sameMarks(marks, marksOf(entries, queued, id)));
    return marks;
  };
  same(chat, 0);
  looks = 0;
  read([...chat, { kind: 'assistant', content: [] }], 0, [], 'a');
  assert.ok(looks <= 12, `${looks} looks at entries it had read`);
  assert.ok(!same([...chat, says('Anything')], 0).get('ROUTER_PASSWORD').said);
  assert.ok(same([...chat, says('Anything'), says('The router is $ROUTER_PASSWORD')], 0).get('ROUTER_PASSWORD').said);
  // In a waiting message, an older page, an entry that was changed, a chat that lost its end, another chat.
  assert.ok(same(chat, 0, 'a', [{ text: 'And $ROUTER_PASSWORD' }]).get('ROUTER_PASSWORD').said);
  assert.ok(same([says('Is $ROUTER_PASSWORD old?'), ...chat], 1).get('ROUTER_PASSWORD').said);
  assert.equal(same([says('Is it old?'), ...chat.slice(0, 1), KEPT, ...work], 2).get('GATE_CODE'), undefined);
  assert.equal(same([KEPT], 2).size, 1);
  assert.equal(same([says('Hello')], 2, 'b').size, 0);
});
