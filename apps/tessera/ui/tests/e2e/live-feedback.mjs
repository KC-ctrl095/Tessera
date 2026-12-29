// Timed observations of the same mock turn, with no model calls.
import fs from 'node:fs';
import path from 'node:path';
import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';
const wall = body => mock('/__mock/live-wall', body);
/** The turn's line as it reads: what it does now, then for how long. */
const line = `(() => { const e = [...document.querySelectorAll('.pane.focused .turn-fold-now, .pane.focused .activity')].find(e => e.checkVisibility());
  return [e, e?.closest('button')?.querySelector('.turn-time')].map(e => e?.textContent.trim()).filter(Boolean).join(' · '); })()`;
const before = process.env.S4_BEFORE === '1';
const out = process.env.E2E_OUT ?? '/tmp';
fs.mkdirSync(path.join(out, 'shots'), { recursive: true });

run(async () => {
  await mock("/__mock/claude-code?state=ready", {});
  const pages = [];
  for (const width of [412, 1440]) {
    const p = await device();
    await p.viewport(width, width === 412 ? 915 : 900, width === 412);
    await signIn(p, `Live feedback ${width}`);
    await p.theme('dark');
    pages.push([p, width]);
  }
  const f = await wall({ phase: 'seed', id: 'ses_live_feedback', notes: 0, steps: 0, claude: true });
  for (const [p] of pages) {
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${f.id}', {pane:m.workspace.focused()}))`);
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.sessions['${f.id}']?.loaded)`);
  }
  if (!before) {
    const labels = await pages[0][0].eval(`__mod('lib/liveToolLabel.ts').then(({inputSize}) => [undefined, 0, 1, 513, 6800].map(inputSize))`);
    check(JSON.stringify(labels) === JSON.stringify([null, null, '≈1 token', '≈143 tokens', '≈1.89k tokens']), 'tool input estimates use compact token counts only when available', labels);
  }
  const start = Date.now();
  for (const [at, expected, old] of [
    [2, /I found two missing numbers/, /^Thinking$/],
    // A call being written names its purpose and how much of it has arrived.
    [10, /Writing a command · ≈1\.89k tokens/, /^Preparing a command$/],
    // One clock, the step's own: this one has run for two seconds, the turn for a minute.
    [60, /^Reading files · [1-3]s$/, /^Running a command$/],
  ]) {
    await sleep(Math.max(0, at * 1000 - (at === 60 ? 2300 : 1400) - (Date.now() - start)));
    await wall({ phase: 'slow', at });
    await sleep(Math.max(0, at * 1000 - (Date.now() - start)));
    for (const [p, width] of pages) {
      const value = await p.eval(line);
      check((before ? old : expected).test(value), `${width} px at ${at} s: ${value}`);
      if (at === 10) check(!await p.eval(`document.body.innerText.includes('wc -l')`), `${width} px: no partial command shown`);
      await p.shot(path.join(out, 'shots', `${before ? "before" : "after"}-${width}-${at}s.png`));
    }
  }
  for (const [p] of pages) await p.close();
  finish();
});
