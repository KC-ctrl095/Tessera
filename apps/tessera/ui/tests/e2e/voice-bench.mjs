// Loopback only. See docs/VOICE.md for the throwaway server setup.
import fs from 'node:fs';
import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const { APP, VOICE_PAIR_FILE, VOICE_WAV, VOICE_BENCH_MOCK } = process.env;
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/$/.test(APP ?? '') || (!VOICE_PAIR_FILE && !VOICE_BENCH_MOCK) || !VOICE_WAV) throw Error('Set the loopback app, pairing-code file (or mock) and WAV fixture');
const wav = fs.readFileSync(VOICE_WAV).toString('base64');
const code = VOICE_PAIR_FILE ? fs.readFileSync(VOICE_PAIR_FILE, 'utf8').trim() : null;
run(async () => {
 for (let sample = 0; sample < (VOICE_BENCH_MOCK ? 3 : 1); sample++) {
  if (VOICE_BENCH_MOCK) { await mock('/__mock/reset'); await mock('/__mock/mosaics/reset'); }
  const p = await device();
  if (VOICE_BENCH_MOCK) {
    await signIn(p, 'Voice bench');
    await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: { bench: true, stream: ${VOICE_BENCH_MOCK === 'stream'} } }))`);
  } else {
    await p.goto(APP);
    await p.eval(`fetch('/api/pair', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({code: ${JSON.stringify(code)}, device_name: 'Voice bench'}) }).then(r => { if (!r.ok) throw Error('Fixture pairing failed: ' + r.status); return r.json(); }).then(j => localStorage.setItem('tessera.token', JSON.stringify(j.token)))`);
    await p.goto(APP);
  }
  await p.waitFor(`!!document.querySelector('[aria-label="Start voice conversation"]')`, 60000);
  await p.eval(`(async () => {
    const store = await __mod('lib/store.ts');
    window.SpeechRecognition = class {};
    // An actual recorded waveform enters the same audio graph as a microphone.
    const NativeContext = window.AudioContext;
    window.__bench = {};
    window.__benchSessions = () => Object.keys(store.state.sessions);
    window.AudioContext = class extends NativeContext {
      createMediaStreamSource() {
        const input = this.createGain(), context = this;
        __bench.feed = async (key) => {
          const source = context.createBufferSource();
          source.buffer = await context.decodeAudioData(Uint8Array.from(atob(${JSON.stringify(wav)}), c => c.charCodeAt(0)).buffer);
          source.connect(input);
          if (key === 'end') __bench.onset = performance.now();
          if (key === 'barge') __bench.barge = performance.now();
          source.onended = () => { if (key === 'end') __bench.end = performance.now(); };
          source.start();
        };
        return input;
      }
    };
    navigator.mediaDevices.getUserMedia = async () => new MediaStream();
    const markFinal = () => { __bench.finals ??= []; __bench.finals.push(performance.now()); };
    const transcribe = store.api.transcribe;
    store.api.transcribe = async (...args) => { const result = await transcribe(...args); if (!args[3] && result.text) markFinal(); return result; };
    const { backend } = await __mod('lib/backend.ts');
    const call = backend.call.bind(backend);
    backend.call = async (req, signal) => { const result = await call(req, signal); if (req.method === 'listen_end' && result?.text) markFinal(); return result; };
    new MutationObserver(() => { if (document.querySelector('.voice-words')?.textContent.trim()) __bench.live ??= performance.now(); }).observe(document.body, { subtree: true, childList: true, characterData: true });
    const AudioPlayer = Audio;
    window.Audio = class extends AudioPlayer {
      constructor(url) {
        super(url);
        this.addEventListener('playing', () => {
          if (__bench.sound != null) return;
          __bench.sound = performance.now();
          __bench.streamOpenAtSound = Object.entries(store.state.sessions).some(([id, s]) =>
            !__bench.prior.includes(id) && s.streaming && !s.streaming.ended && !s.entries.some(e => e.kind === 'assistant'));
        });
        this.addEventListener('ended', () => { __bench.ended ??= performance.now(); });
      }
      pause() { if (__bench.barge && !this.ended) __bench.stopped ??= performance.now(); super.pause(); }
    };
    const watch = () => {
      for (const [id, session] of Object.entries(store.state.sessions)) {
        if (!__bench.prior || __bench.prior.includes(id)) continue;
        if (session.streaming?.content.some(p => p?.type === 'text' && p.text)) __bench.model ??= performance.now();
        if (session.entries.some(e => e.kind === 'assistant' && e.stop === 'stop')) __bench.stepKnown ??= performance.now();
      }
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  })()`);
  // One pairing, browser context and conversation per measurement. Run the
  // shell wrapper again for another independent sample.
  await p.click('[aria-label="Start voice conversation"]');
  await p.waitFor(`document.querySelector('.voice-status')?.dataset.phase === 'listening'`);
  await p.eval(`(async () => { const {feed} = __bench; window.__bench = {feed, prior: __benchSessions()}; await feed('end'); })()`);
  await p.waitFor(`__bench.sound`, 30000);
  await sleep(520); // beyond the loudspeaker onset guard
  await p.eval(`__bench.feed('barge')`);
  try { await p.waitFor(`__bench.stopped && __bench.finals?.length >= 2`, 12000); }
  catch (error) {
    console.log('barge fixture state', await p.eval(`JSON.stringify({ ...__bench, phase: document.querySelector('.voice-status')?.dataset.phase, note: document.querySelector('.toast-error')?.textContent })`));
    throw error;
  }
  const b = await p.eval(`(() => { const b = __bench; return { final: b.finals[0]-b.end, model: b.model-b.end, sound: b.sound-b.end, model_to_sound: b.sound-b.model, barge: b.stopped-b.barge, first_words: b.live-b.onset, step_known: b.stepKnown-b.end, early: b.streamOpenAtSound }; })()`);
  console.log('milliseconds', JSON.stringify(b));
  check(b.final >= 0 && b.final <= b.model && b.model <= b.sound && b.barge >= 0, 'plain answer plays; barge-in clips reach recognition');
  check(b.early === true, 'first playback occurs while the first model stream is open');
  await p.eval(`document.querySelector('[aria-label="End voice conversation"]').click()`);
  await p.close();
 }
  finish();
});
