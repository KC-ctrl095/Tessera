// The address a program shows in its terminal (lib/shownPages.ts), found so that a phone can open it with one press:
// whole, whichever way it was broken over lines, and only Anthropic's own pages count as the sign-in page.
import assert from 'node:assert/strict';
import test from 'node:test';
import { anthropicPage, lastAddress, linkTarget } from '../src/lib/shownPages.ts';

const PAGE = 'https://claude.ai/oauth/authorize?code=true&client_id=made-up&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Fcallback&state=not-a-real-state';
/** A program's lines on a screen of `cols`: broken by the terminal, or by the program itself at the edge. */
const rows = (lines, cols, byProgram = false) => lines.flatMap((l) => (l.match(new RegExp(`.{1,${cols}}`, 'g')) ?? ['']).map((text, i) => ({ text, wrapped: i > 0 && !byProgram })));

test('an address is put together again from its lines', () => {
  for (const cols of [32, 44, 60, 200]) for (const byProgram of [false, true])
    assert.equal(lastAddress(rows(['Opening browser to sign in…', PAGE, '', 'Paste code here if prompted > '], cols, byProgram), cols), PAGE, `${cols} ${byProgram}`);
  assert.equal(lastAddress(rows([`visit: ${PAGE}`, 'then come back'], 40), 40), PAGE);
  // The last one counts, without the full stop of its sentence.
  assert.equal(lastAddress(rows(['See https://a.example/x.', 'or https://b.example/y).'], 80), 80), 'https://b.example/y');
  assert.equal(lastAddress(rows(['no address here', 'http://plain.example/'], 80), 80), null);
  assert.equal(lastAddress([], 80), null);
});

test('a link leads where it says, not where its words do', () => {
  assert.equal(linkTarget(`;${PAGE}`), PAGE);
  assert.equal(linkTarget(`id=7;${PAGE}`), PAGE);
  for (const other of [';', ';file:///etc/passwd', ';javascript:alert(1)', ';http://claude.ai/x', ';https://claude.ai/a b']) assert.equal(linkTarget(other), null, other);
});

test("only Anthropic's own pages are the sign-in page", () => {
  for (const yes of [PAGE, 'https://claude.com/cai/oauth', 'https://console.anthropic.com/oauth/authorize?x=1']) assert.ok(anthropicPage(yes), yes);
  for (const no of ['https://claude.ai.example.com/oauth', 'https://notclaude.ai/', 'http://claude.ai/', 'https://claude.ai@example.com/', `https://user:${'pw'}@claude.ai/`, 'https://claude.ai:8443/', 'nonsense']) assert.equal(anthropicPage(no), null, no);
});
