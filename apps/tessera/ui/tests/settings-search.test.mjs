// The search in Settings (components/settings/searchIndex.ts): questions in one's own words, and what it says of
// something Tessera doesn't have.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/components/settings/searchIndex.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { closestSection, entries, findRows, missingFor } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
const first = (query) => findRows(query)[0]?.target.id;
const missing = (query) => missingFor(query, findRows(query))?.text ?? '';

test('a question in plain words leads to its row', () => {
  assert.equal(first('make the text bigger'), 'look-text-size');
  assert.equal(first('add my phone'), 'add-device');
  assert.equal(first('delete what it knows about me'), 'shared-profile');
  assert.equal(first('stop the alerts at night'), 'notification-quiet-hours');
  assert.equal(first('turn off alerts'), 'device-notifications');
  for (const word of ['update', 'version', 'upgrade', 'new version', 'release', 'github', 'check for updates']) assert.equal(first(word), 'app-versions', word);
  assert.equal(first('install updates at night'), 'update-auto');
  for (const word of ['steps', 'show steps', 'work', 'tool calls', 'commands', 'answers only', 'see what the agent does']) {
    assert.equal(first(word), 'look-work', word);
    assert.equal(missing(word), '', word);
  }
});

test('where nothing fits, a page is offered only for words that are like its own', () => {
  const pages = [
    { label: 'Models & keys', hint: 'Providers, sign-in and default models', keys: 'api key provider login' },
    { label: 'Privacy & safety', hint: 'Permissions and passwords', keys: 'password secret' },
    { label: 'Appearance', hint: 'Theme and text size' },
  ];
  const near = (query) => closestSection(query, pages)?.label;
  for (const query of ['enter key', 'key for the shed', 'xyzzy', 'the model railway', 'pass the salt']) assert.equal(near(query), undefined, query);
  assert.equal(near('modles'), 'Models & keys');
  assert.equal(near('change my pasword'), 'Privacy & safety');
  assert.equal(near('apearance'), 'Appearance');
});

test('every question of the help page leads to it, where no row answers it by name', () => {
  const page = readFileSync(new URL('../../../../docs/help/how-do-i.md', import.meta.url), 'utf8');
  const asked = [...page.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.ok(asked.length > 10);
  for (const q of asked) assert.ok(findRows(q).some((r) => r.target.id === 'help-how-do-i'), q);
  for (const q of ['delete a chat', 'write a note', 'repeat every day', 'show it a picture']) assert.equal(first(q), 'help-how-do-i', q);
});

test('what Tessera does not have is said, until a row has its name', () => {
  assert.match(missing('make a backup of my chats'), /no backups/);
  entries.push({ target: { tab: 'connection', id: 'try' }, label: 'Copies', home: 'Connection', help: 'Kept every night.', aliases: ['backup'] });
  assert.equal(missing('make a backup of my chats'), '');
  assert.equal(missing('backup'), '');
});
