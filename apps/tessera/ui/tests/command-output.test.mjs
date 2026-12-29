// What a person reads of a command's output (lib/commandOutput.ts): what it printed, without what the server tells the agent of
// its end (crates/core/src/tools/bash.rs `format_result`).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const js = (file) => ts.transpileModule(readFileSync(new URL(`../src/lib/${file}.ts`, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const page = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const { commandOutput, bothEnds } = await import(page(js('commandOutput').replace('"./images"', `"${page(js('images'))}"`)));

const ALONE = "The user stopped this command, not your work: go on, and don't start it again unless they ask for it.";
const CLEANED = 'Stopped `job-ye6c2f43`; cleanup checked 2 known processes, with none still running. Cleanup is best-effort. A daemon that cleared its environment and detached before observation may escape.';
/** What the server keeps with a command it stopped here, and with one on another computer. */
const here = (more) => ({ exit_code: -9, stopped: true, job_id: 'job-ye6c2f43', cleanup_pending: false, output_draining: false, cleanup_best_effort: true, ...more });
const there = { exit_code: null, stopped: true, job_id: 'job-ye6c2f43', artifact: null, by: 'person' };

test('a command that has ended: what it printed, without its last line', () => {
  assert.equal(commandOutput('45 parts\n[exit 0 · 0.9s]', { exit_code: 0, stopped: false, job_id: null, cleanup_pending: false }), '45 parts');
  assert.equal(commandOutput('(no output) [exit 1 · 0.1s]', { exit_code: 1 }), '');
  assert.equal(commandOutput('[1/2] one\n[2/2] two', undefined), '[1/2] one\n[2/2] two');
});

test('one that goes on in the background: nothing of what its agent can do with it', () => {
  const go = ' To go on by yourself when it ends, send `job` {"action":"wake","when":"exit","id":"job-ye6c2f43","for":"what the user waits for"} and end your turn.';
  const running = { background: true, job_id: 'job-ye6c2f43' };
  for (const more of ['', go]) {
    assert.equal(commandOutput(`Started background job \`job-ye6c2f43\` (running). First output:\npart 1\nUse \`job\` with id="job-ye6c2f43" to read output, wait, or kill.${more}`, running), 'part 1');
    assert.equal(commandOutput(`part 1\n[running · 120.0s]\nThe command is still running after 120s and continues as background job \`job-ye6c2f43\`. Use \`job\` to wait for it, read new output, or kill it.${more}`, running), 'part 1');
    assert.equal(commandOutput(`Still running on nas: no result yet\nThe command continues as background job \`job-ye6c2f43\`. Use \`job\` to wait, read new output, or stop it.${more}`, running), '');
  }
});

test('stopped by a person: nothing of what its agent is told about that', () => {
  const printed = '[1/45] Compiling part 1\n[2/45] Compiling part 2';
  for (const [end, details] of [
    [`[killed · 8.5s]\n${CLEANED}\n${ALONE}`, here({ by: 'person' })],
    [`[exit 143 · 8.5s]\n${CLEANED}\n${ALONE}`, here({ exit_code: 143, by: 'person' })],
    ['[stopped; cleanup pending · 8.5s]\nStopped; cleanup still running (job `job-ye6c2f43`).', here({ exit_code: null, cleanup_pending: true })],
    ['[stopped; output still draining · 8.5s]\nTree cleaned up; output still draining (job `job-ye6c2f43`).\n' + CLEANED, here({ exit_code: null, output_draining: true })],
    [`[killed · 8.5s]\n${CLEANED}\nInterrupted by the user.`, here()],
  ]) {
    assert.equal(commandOutput(`${printed}\n${end}`, details), printed, end);
    assert.equal(commandOutput(`(no output) ${end}`, details), '', end);
  }
  assert.equal(commandOutput('(no output) [not started: stopped]\n`job-ye6c2f43` was still waiting for its turn. It doesn\'t start any more.\n' + ALONE, here({ by: 'person' })), '');
});

test('nor of one stopped on another computer', () => {
  for (const end of ['\n[stopped · 5.0s]', '\n[stopped]', '\n[exit 143 · 5.0s]', '\n[exit 143]', ''])
    assert.equal(commandOutput(`[ended without an exit code: · 5.0s]\n[1/45] part 1\n[2/45] part 2${end}\n${ALONE}`, there), '[1/45] part 1\n[2/45] part 2', end);
  assert.equal(commandOutput(`[ended without an exit code: · 0.2s]\n(no output) [stopped · 0.2s]\n${ALONE}`, there), '');
  assert.equal(commandOutput(`[stop requested, not confirmed]\n${ALONE}`, there), '');
});

test('what a program of somebody else printed stays as it is', () => {
  const log = 'Stopped web\n[exit 0 · 0.3s]\nStopped db\nThe user stopped this command once.';
  assert.equal(commandOutput(log, { stopped: true, by: 'person' }), log);
  assert.equal(commandOutput(`${log}\n[exit 0 · 0.1s]`, { exit_code: 0, stopped: false, job_id: null, cleanup_pending: false }), log);
  // And in one that was stopped, whatever its lines look like.
  assert.equal(commandOutput(`${log}\n[killed · 2.0s]\n${CLEANED}`, here()), log);
});

// tools/mod.rs `fit_output`, util.rs `head_tail`.
const cut = (gap, all) => `file-1\nfile-2\n\n[… ${gap} omitted …]\n\nfile-9\n\n[Output truncated. Full output (${all} bytes) saved as artifact \`art_5c1\`; use recall with artifact="art_5c1" and offset/grep to see more.]`;

test('of a very long one it says between start and end what is missing, and nothing of where its agent finds that', () => {
  const both = 'file-1\nfile-2\n\n[… 19,182 lines left out …]\n\nfile-9';
  assert.equal(bothEnds(cut('767235 bytes / 19182 lines', 800003)), both);
  assert.equal(commandOutput(`${cut('767235 bytes / 19182 lines', 800003)}\n[exit 0 · 0.1s]`, { exit_code: 0, stopped: false, job_id: null, cleanup_pending: false }), both);
  assert.equal(commandOutput(`${cut('767235 bytes / 19182 lines', 800003)}\n[killed · 8.5s]\n${CLEANED}\n${ALONE}`, here()), both);
  assert.equal(bothEnds(cut('767235 bytes / 1 lines', 800003)), 'file-1\nfile-2\n\n[… 749 KB left out …]\n\nfile-9');
  assert.equal(bothEnds('file-1\nfile-2'), 'file-1\nfile-2');
});
