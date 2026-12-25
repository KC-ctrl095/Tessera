// Passwords in ordinary sentences, found on the device the way the server finds them (src/lib/typedSecrets.ts):
// the sentences are the ones crates/core/src/tools/typed.rs is tested with.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { findSecrets, findTyped } from '../dev/typed-secrets.mjs';

const { taken, left } = JSON.parse(readFileSync(new URL('./fixtures/typed-secrets.json', import.meta.url), 'utf8'));

test('a password in a sentence is found, whole and with its name', () => {
  assert.ok(taken.length >= 40);
  for (const [text, wanted] of taken) {
    const found = findTyped(text);
    assert.deepEqual(found.map((f) => f.what), wanted.map((w) => w[1]), text);
    // Compared without printing a value.
    assert.ok(found.every((f, i) => f.value === wanted[i][0]), `another value in: ${text}`);
    assert.deepEqual(found.map((f) => f.user), wanted.map((w) => w[3]), text);
  }
});

test('a sentence about passwords stays as typed', () => {
  assert.ok(left.length >= 40);
  for (const text of left) assert.deepEqual(findTyped(text).map((f) => f.what), [], text);
});

/** What a person sees of `text` before the server has it, a mark for each thing that will be taken out. */
const seen = (text, sentences) => {
  let at = 0, out = '';
  for (const s of findSecrets(text, sentences)) { out += `${text.slice(at, s.start)}[${s.what}]`; at = s.end; }
  return out + text.slice(at);
};

test('a message on its way shows nothing the server will take out of it', () => {
  const key = `sk-or-v1-${'4f8a2c6e'.repeat(4)}`;
  assert.equal(seen(`Use my key ${key} please`), 'Use my key [OpenRouter API key] please');
  assert.equal(seen(`The key is ${key} and the router password is Sunflower-2291, thanks`), 'The key is [OpenRouter API key] and the router password is [Router password], thanks');
  // Said once more in other words, but never a part of a longer word.
  assert.equal(seen('The router password is Sunflower-2291. Yes, Sunflower-2291, not Sunflower-22910.'), 'The router password is [Router password]. Yes, [Router password], not Sunflower-22910.');
  assert.equal(seen('Your verification code is 482913'), 'Your verification code is [One-time code]');
  assert.equal(seen('My 2FA key: jbsw y3dp ehpk 3pxp'), 'My 2FA key: [Two-factor key]');
  assert.equal(seen('The 2FA key setting should have more words'), 'The 2FA key setting should have more words');
  assert.equal(seen('Example: sk-or-v1-EXAMPLEEXAMPLEEXAMPLEEXAMPLE'), 'Example: sk-or-v1-EXAMPLEEXAMPLEEXAMPLEEXAMPLE');
});

test('a message is read at once, however long it is and whatever is in it', () => {
  const at = (text) => runInNewContext('findSecrets(text)', { findSecrets, text }, { timeout: 5000 });
  assert.deepEqual(at('the router password is ab5greenkettlesonthewindowsill!2024').map((s) => s.what), ['Router password']);
  const long = (s) => s.repeat(100_000 / s.length);
  for (const text of [
    long('Please look at the lamp in the hall, the password of the router is somewhere in my notes. '),
    long('0123456789abcdef'), long('password: '), long('password "'), long('password is '), long('login '), long('password:\n'),
    long('router password: Kq7#mm1Zx '), long('password: "Kq7#mm1Zx" '), long('ftp://anna:Kq7mm1Zx@box.example '),
    long('{"password": "none", "a": [1, 2]}; '), `password is a${long('!')}`, `password is ${long('a(')}`,
  ]) at(text);
});

test('a server that knows the formats alone leaves a sentence as typed', () => {
  assert.equal(seen('The router password is Sunflower-2291', false), 'The router password is Sunflower-2291');
  assert.equal(seen(`Key: ghp_${'Q7v2Lm9Xc4'.repeat(3)}`, false), 'Key: [GitHub token]');
});
