// Replay real decoder hypotheses with deliberately placed local audio gaps.
// Optional argument is a baseline flow.ts to check the same replay against it.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import ts from 'typescript';
const path = process.argv[2] ?? new URL('../src/lib/voice/flow.ts', import.meta.url);
const source = fs.readFileSync(path, 'utf8').replace(/^import .*markdown.*$/m, '');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { Pauses } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const cases = [
  { name: 'timer', at: 1680, gap: 880 },
  { name: 'weather', at: 2080, gap: 880 },
  { name: 'window', at: 1640, gap: 880 },
  { name: 'read', at: 3200, gap: 920 },
  { name: 'noise', at: 1800, gap: 800 },
];
for (const { name, at, gap } of cases) {
  const trace = JSON.parse(fs.readFileSync(new URL(`./fixtures/voice-traces/${name}.json`, import.meta.url)));
  const pause = new Pauses();
  const end = Math.ceil(trace.at(-1).ms / 40) * 40 + gap;
  let cursor = 0, text = '', finish;
  for (let ms = 0; ms <= end + 1600; ms += 40) {
    while (trace[cursor] && trace[cursor].ms + (trace[cursor].ms > at ? gap : 0) <= ms) {
      const next = trace[cursor++];
      if (!next.final) text = next.text; // Final is only available after listen_end.
    }
    const level = ms >= 280 && (ms < at || ms >= at + gap) && ms <= end ? .36 : 0;
    if (pause.tick(level, 1000 + ms, false, text).finish) { finish = ms; break; }
  }
  assert.ok(finish >= end + 680 && finish <= end + 1360, `${name}: must finish after the complete clip; got ${finish}, last voice ${end}`);
  console.log(`ok ${name}: no send in the ${gap} ms gap, final quiet ${finish - end} ms`);
}
for (const [text, wait] of [['milk and bread', 1360], ['first milk and bread', 1360], ['the weather tomorrow looks clear', 1000]]) {
  const pause = new Pauses();
  for (let at = 1000; at <= 1600; at += 40) pause.tick(.4, at);
  assert.equal(pause.tick(0, 2360, false, text, true).finish, false, 'an endpoint delayed into a later pause cannot send');
  assert.equal(pause.tick(0, 1600 + wait, false, text).finish, true);
}
console.log('ok first list item and a delayed endpoint');
