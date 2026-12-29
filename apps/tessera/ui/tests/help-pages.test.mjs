// The help pages a person reads in the app (docs/help): short, in plain words, and true to the app.
// A bold word is something on the screen, so it has to be a word the app really shows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const ui = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.join(ui, '../../..');
const read = (...at) => fs.readFileSync(path.join(...at), 'utf8');

function load(file) {
  const js = ts.transpileModule(read(ui, 'src', file), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  new Function('exports', 'require', js)(exports, require);
  return exports;
}
const { HELP_PAGES, SECTIONS, inApp } = load('lib/helpPages.ts');

/** The server's table of pages: name → title and file under docs/. */
const served = new Map(
  [...read(repo, 'crates/core/src/guides.rs').matchAll(/guide!\(\s*"([^"]+)",\s*"([^"]+)",\s*"([^"]+)"\s*\)/g)].map((m) => [m[1], { title: m[2], file: m[3] }]),
);
const pages = HELP_PAGES.map((p) => ({ ...p, ...served.get(p.name), text: served.has(p.name) ? read(repo, 'docs', served.get(p.name).file) : '' }));
/** Words as they are seen: links as their words, without the marks. */
const seen = (markdown) => markdown.replace(/\]\([^)]*\)/g, ']').replace(/[[\]]/g, '');

test('every page Help & tour lists is a short page of its own, with that title', () => {
  assert.ok(pages.length >= 7 && pages[0].name === 'how-do-i', 'How do I comes first');
  for (const p of pages) {
    assert.ok(served.has(p.name), `the server has ${p.name}`);
    assert.match(p.file, /^help\//, `${p.name} is a page written for people, not a technical document`);
    assert.equal(served.get(p.name).title, p.title, p.name);
    assert.equal(p.text.split('\n')[0], `# ${p.title}`, p.name);
    assert.ok(p.text.split(/\s+/).length < 600, `${p.name} is short`);
  }
});

test('the first page answers fifteen or so questions, each in a few sentences', () => {
  const sections = pages[0].text.split('\n## ').slice(1);
  assert.ok(sections.length >= 10 && sections.length <= 16, `${sections.length} answers`);
  for (const s of sections) {
    const [question, ...body] = s.split('\n');
    const words = seen(body.join(' ')).trim().split(/\s+/);
    assert.ok(words.length <= 60, `${question}: ${words.length} words`);
    assert.ok(seen(body.join(' ')).split(/[.?!](?:\s|$)/).filter((x) => x.trim()).length <= 4, `${question}: too many sentences`);
  }
});

test('no file names, settings keys, modes or other words of the trade', () => {
  // Settings shows the word sandbox, so a page may name it in bold, once it has said what it is.
  const banned = [
    [/`/, 'code'], [/\b[\w-]+\.(md|toml|json|db|key|log|exe|apk|conf|yml|sh|ps1|service)\b/i, 'a file name'], [/~\/|%[A-Z]+%|\$[A-Z_]{3,}/, 'a folder or a variable'],
    [/\b(config|serde|base64|RPC|endpoint|daemon|systemd|SHA256\w*|env var|mode 0\d{3}|wire|(?<!\*\*)sandbox(ed)?)\b/i, 'a technical word'], [/—|–|;/, 'a dash or a semicolon'],
  ];
  for (const p of pages)
    for (const [bad, what] of banned) assert.doesNotMatch(seen(p.text), bad, `${p.name}: ${what}`);
});

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [read(dir, e.name)] : []));
// Comments are not on anybody's screen.
const shown = walk(path.join(ui, 'src')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

test('a bold word is a word the app shows', () => {
  const missing = [];
  for (const p of pages)
    for (const [, bold] of seen(p.text).matchAll(/\*\*([^*]+)\*\*/g))
      for (const word of bold.split(' → ')) if (!shown.includes(word)) missing.push(`${p.name}: ${word}`);
  assert.deepEqual(missing, []);
  // And the check is not blind: a word nothing shows is found out.
  assert.ok(!shown.includes('Allow this one time'));
});

test('the app says these things in everyday words', () => {
  const trade = ['tool call', 'stored output', 'editing tools', 'capture speech', 'capture audio', 'device entries'];
  assert.deepEqual(trade.filter((w) => shown.toLowerCase().includes(w)), []);
});

test('links between pages open in the app, and a file it does not show reads as words', () => {
  const at = inApp('See [Reaching Tessera from anywhere](anywhere.md) and [docs/SECURITY.md](docs/SECURITY.md), then [CONTRIBUTING.md](CONTRIBUTING.md) or [the site](https://example.com) ![a picture](docs/images/x.png).', false);
  assert.equal(at, 'See [Reaching Tessera from anywhere](#page=remote-access) and [How Tessera keeps you safe](#page=security), then CONTRIBUTING.md or [the site](https://example.com) ![a picture](docs/images/x.png).');
  // Every link written in a help page goes to a page.
  for (const p of pages) {
    const links = [...p.text.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
    for (const to of links) assert.match(inApp(`[x](${to})`, false), /\(#page=|\(https:/, `${p.name}: ${to}`);
  }
});

test('with Settings open, a Settings path in a page takes you there', () => {
  const path_ = '**Settings → Privacy & safety → Passwords & keys**, **Settings → Devices → Add…** and **Settings → Models**.';
  assert.equal(inApp(path_, false), path_);
  assert.equal(inApp(path_, true), '**[Settings → Privacy & safety → Passwords & keys](#go=secrets)**, **[Settings → Devices → Add…](#go=devices)** and **[Settings → Models](#go=models)**.');
  // The names are the ones Settings gives its sections.
  const settings = read(ui, 'src/components/Settings.tsx');
  for (const [label, id] of Object.entries(SECTIONS)) assert.match(settings, new RegExp(`id: "${id}",[^\\n]*label: "${label}"`), label);
  // Every path written in a page leads somewhere.
  for (const p of pages)
    for (const [, bold] of seen(p.text).matchAll(/\*\*(Settings → [^*]+)\*\*/g)) assert.match(inApp(`**${bold}**`, true), /#go=/, `${p.name}: ${bold}`);
});
