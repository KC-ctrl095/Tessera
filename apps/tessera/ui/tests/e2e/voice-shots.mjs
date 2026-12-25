// Optional review captures. Run with PREFIX=before|after SHOT_DIR=… sh tests/e2e/run.sh voice-shots.
import fs from 'node:fs';
import path from 'node:path';
import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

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
      window.words = (text, isFinal = true, stable = '') => this.onresult?.({ results: [
        ...(stable ? [{ 0: { transcript: stable }, isFinal: true }] : []), { 0: { transcript: text }, isFinal }
      ] });
      window.denied = () => this.onerror?.({ error: 'not-allowed' });
    }
    abort() {}
  };
  window.SpeechSynthesisUtterance = class {};
  Object.defineProperty(window, 'speechSynthesis', { value: { getVoices: () => [{ localService: true, lang: 'en-US', name: 'Offline test voice (Natural)' }], speak(utterance) { utterance.onstart?.(); }, cancel() {} } });
})()`;
const user = 'Tell me something about the moon.';
run(async () => {
  if (!process.env.VOICE_CANDIDATES_ONLY) for (const [name, width, height, dpr, mobile] of devices) for (const theme of ['dark', 'light']) {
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
    await p.eval(`words('something about', false, 'Tell me ')`);
    await p.shot(path.join(out, `${prefix}-live-${name}-${theme}.png`));
    await p.eval(`words(${JSON.stringify(user)})`);
    await p.waitFor(`document.querySelector('.voice-status')?.dataset.phase === 'waiting' && typeof releaseAnswer === 'function'`);
    await p.shot(path.join(out, `${prefix}-thinking-${name}-${theme}.png`));
    await p.eval(`releaseAnswer()`);
    await p.waitFor(`document.querySelector('.voice-status')?.dataset.phase === 'speaking'`);
    check(await p.eval(`(() => { const row = document.querySelector('.voice-status'), r = row.getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1 && document.documentElement.scrollWidth <= innerWidth && [...row.querySelectorAll('button')].every(b => b.offsetWidth >= 44 && b.offsetHeight >= 44); })()`), `${name}/${theme}: voice fits and controls are at least 44px`);
    await p.shot(path.join(out, `${prefix}-speaking-${name}-${theme}.png`));
    await p.eval(`denied()`);
    await p.waitFor(`document.querySelector('.toast-error') && !document.querySelector('.voice-status')`);
    await p.shot(path.join(out, `${prefix}-error-${name}-${theme}.png`));
    await p.close();
  }
  if (process.env.VOICE_CANDIDATES) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device(); await p.viewport(344, 882, true, 2.625); await signIn(p, 'Voice mark review'); await p.theme('dark');
    await p.eval(fake);
    await p.waitFor(`document.querySelector('.pane.focused [aria-label="Start voice conversation"]')`);
    await p.click('.pane.focused [aria-label="Start voice conversation"]');
    await p.waitFor(`document.querySelector('.voice-mark i') && typeof words === 'function'`);
    const bounds = await p.eval(`(() => { const { x,y,width,height } = document.querySelector('.voice-status').getBoundingClientRect(); return { x,y,width,height }; })()`);
    for (const name of ['reed', 'signal', 'rail']) {
      const css = name === 'reed' ? '' : fs.readFileSync(path.join(process.env.VOICE_CANDIDATES, `${name}.css`), 'utf8');
      await p.eval(`(() => { document.querySelector('#voice-candidate')?.remove(); const rule = document.createElement('style'); rule.id = 'voice-candidate'; rule.textContent = ${JSON.stringify(css)}; document.head.append(rule); })()`);
      for (const phase of ['listening', 'waiting', 'speaking']) {
        await p.eval(`document.querySelector('.voice-status').dataset.phase = '${phase}'; document.querySelector('.voice-label').textContent = '${{ listening: 'Listening', waiting: 'Thinking', speaking: 'Speaking' }[phase]}';`);
        await sleep(150);
        await p.shot(path.join(out, `candidate-${name}-${phase}.png`), bounds);
      }
      await p.eval(`document.querySelector('.voice-status').dataset.phase = 'listening'; document.querySelector('.voice-label').textContent = 'Listening'; document.querySelector('.voice-mark').style.setProperty('--voice-level', '0');`);
      await sleep(150);
      await p.eval(`(() => {const mark = document.querySelector('.voice-mark'); mark.style.setProperty('--voice-level', '.9'); getComputedStyle(mark.firstElementChild).transform; window.__voiceMotion = mark.getAnimations({subtree:true}); for (const a of __voiceMotion) { a.pause(); a.currentTime = 0; }})()`);
      for (let i = 0; i < 8; i++) {
        await p.eval(`__voiceMotion.forEach(a => a.currentTime = ${i * 16})`);
        await p.shot(path.join(out, `frame-${name}-${i}.png`), bounds);
      }
    }
    await p.eval(`document.querySelector('#voice-candidate')?.remove(); document.querySelector('.voice-mark').style.setProperty('--voice-level','0');`);
    for (const [i, text] of ['', 'Tell', 'Tell me', 'Tell me something', 'Tell me something a boat', 'Tell me something about', 'Tell me something about the', 'Tell me something about the moon'].entries()) {
      const stable = i < 3 ? '' : 'Tell me ';
      await p.eval(`words(${JSON.stringify(text.slice(stable.length))}, false, ${JSON.stringify(stable)})`);
      await p.shot(path.join(out, `frame-words-${i}.png`), bounds);
    }
    await p.close();
  }
  finish();
});
