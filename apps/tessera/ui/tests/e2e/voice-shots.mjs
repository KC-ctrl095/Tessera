// Optional review captures. Run with PREFIX=before|after SHOT_DIR=… sh tests/e2e/run.sh voice-shots.
import fs from 'node:fs';
import path from 'node:path';
import { check, device, finish, mock, run, signIn } from './cdp.mjs';

const out = process.env.SHOT_DIR;
if (!out) throw Error('Set SHOT_DIR for the review captures');
fs.mkdirSync(out, { recursive: true });
const prefix = process.env.PREFIX ?? 'after';
const devices = [['fold', 750, 832, 2.625, true], ['cover', 344, 882, 2.625, true],
  ['phone', 412, 915, 2.625, true], ['tablet', 1316, 822, 2.25, true],
  ['win125', 1536, 816, 1.25, false], ['desktop', 1440, 900, 1, false]];
const fake = `(() => {
  window.SpeechRecognition = class {
    static async available() { return 'available'; }
    start() {
      window.words = text => this.onresult?.({ results: [{ 0: { transcript: text }, isFinal: true }] });
      window.denied = () => this.onerror?.({ error: 'not-allowed' });
    }
    abort() {}
  };
  window.SpeechSynthesisUtterance = class {};
  Object.defineProperty(window, 'speechSynthesis', { value: { getVoices: () => [{ localService: true, lang: 'en-US' }], speak(utterance) { utterance.onstart?.(); }, cancel() {} } });
})()`;
const user = 'Tell me something about the moon.';
run(async () => {
  for (const [name, width, height, dpr, mobile] of devices) for (const theme of ['dark', 'light']) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device(); await p.viewport(width, height, mobile, dpr); await signIn(p, 'Voice review'); await p.theme(theme);
    if (name === 'fold') {
      await p.eval(`__mod('lib/workspace.ts').then(m => m.splitPane('right'))`);
      await p.waitFor(`document.querySelectorAll('.pane').length === 2`);
    }
    await p.eval(fake);
    // Hold the scripted model's first turn until the waiting state can be shot.
    await p.eval(`__mod('lib/store.ts').then(m => {
      const send = m.api.send;
      m.api.send = (...args) => { window.releaseAnswer = () => send(...args); return Promise.resolve(null); };
    })`);
    await p.click('.pane.focused [aria-label="Start voice conversation"]');
    await p.waitFor(`document.querySelector('.voice-status')?.dataset.phase === 'listening'`);
    await p.shot(path.join(out, `${prefix}-listening-${name}-${theme}.png`));
    await p.eval(`words(${JSON.stringify(user)})`);
    await p.waitFor(`document.querySelector('.voice-status')?.dataset.phase === 'waiting' && typeof releaseAnswer === 'function'`);
    await p.shot(path.join(out, `${prefix}-thinking-${name}-${theme}.png`));
    await p.eval(`releaseAnswer()`);
    await p.waitFor(`document.querySelector('.voice-status')?.dataset.phase === 'speaking'`);
    check(await p.eval(`(() => { const r = document.querySelector('.voice-status').getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1 && document.documentElement.scrollWidth <= innerWidth; })()`), `${name}/${theme}: voice fits`);
    await p.shot(path.join(out, `${prefix}-speaking-${name}-${theme}.png`));
    await p.eval(`denied()`);
    await p.waitFor(`document.querySelector('.toast-error') && !document.querySelector('.voice-status')`);
    await p.shot(path.join(out, `${prefix}-error-${name}-${theme}.png`));
    await p.close();
  }
  finish();
});
