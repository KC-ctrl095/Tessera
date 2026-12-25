import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Settings › Models: the help under "Model for new chats" says what really
// happens to a bot's chats (they follow the bot unless a model was picked in
// the chat itself; engine/bot_model.rs), in plain words.
const source = readFileSync(new URL('../src/components/settings/ModelsTab.tsx', import.meta.url), 'utf8');
const help = /default:\s*\{\s*title:\s*"Model for new chats",\s*help:\s*"([^"]+)"/.exec(source)?.[1] ?? '';

test("the default model's help says in one sentence what it leaves alone: the chats there are, and bots", () => {
  assert.ok(help, 'the help text was found');
  assert.match(help, /Chats you already have keep theirs/);
  assert.match(help, /bots their own/);
  assert.match(help, /^[^.;]+\.$/, 'one plain sentence');
});
