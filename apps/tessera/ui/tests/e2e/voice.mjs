import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const fakeDevice = `(() => {
  window.__voice = { starts: 0, cancels: 0, utterances: [], stopped: 0 };
  class Recognition {
    static async available() { return 'available'; }
    start() { if (!this.processLocally) throw Error('Cloud recognition was started'); __voice.current = this; __voice.starts++; }
    stop() { if (this.onresult && __voice.words) this.onresult({ results: [{ 0: { transcript: __voice.words }, isFinal: true }] }); this.onend?.(); }
    abort() { __voice.cancels++; }
  }
  window.SpeechRecognition = Recognition;
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
    getVoices: () => [{ localService: true, lang: 'en-US', name: 'Offline test voice (Natural)' }],
    speak: u => { __voice.utterances.push(u.text); __voice.playing = u; u.onstart?.(); },
    cancel: () => { __voice.stopped++; __voice.playing = null; }, addEventListener() {}, removeEventListener() {}
  } });
  window.__words = (text, final = false) => { __voice.words = text; __voice.current.onresult?.({ results: [{ 0: { transcript: text }, isFinal: final }] }); };
})()`;
async function until(p, expression, note) {
  for (let i = 0; i < 100; i++) { if (await p.eval(expression)) return; await sleep(100); }
  console.log('voice timeout', note, await p.eval(`({ phase: document.querySelector('.voice-status')?.dataset.phase, note: document.querySelector('.voice-status')?.textContent, errors: [...document.querySelectorAll('.toast,.part-error,.form-error')].map(e => e.textContent), preview: window.__preview, engine: document.querySelector('[aria-label="Where speech is handled"]')?.value, buttons: [...document.querySelectorAll('#set-voice button')].map(e => [e.textContent, e.disabled]) })`), p.errors);
  throw Error(`Timed out: ${note}`);
}
const phase = (value) => `document.querySelector('.voice-status')?.dataset.phase === '${value}'`;
const hitArea = (p, selector, size = 44) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; const r = e.getBoundingClientRect(); return r.width >= ${size - 0.5} && r.height >= ${size - 0.5} && [[.1,.1],[.9,.9],[.5,.5]].every(([x,y]) => e.contains(document.elementFromPoint(r.x+r.width*x,r.y+r.height*y))); })()`);
const apiCall = (name, params = '{}') => `__mod('lib/store.ts').then(m => m.api.${name}(${params}))`;
/** Its button comes back a second after Stop, Send and End went: whoever presses one of those twice starts nothing. */
const talk = async (p) => {
  await until(p, `!!document.querySelector('[aria-label="Start voice conversation"]')`, 'the voice button');
  await p.click('[aria-label="Start voice conversation"]');
};

run(async () => {
  for (const [label, w, h, mobile] of [['desktop', 1440, 900, false], ['phone', 344, 812, true], ['fold', 841, 701, true]]) {
    for (const theme of ['dark', 'light']) {
      await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
      const p = await device(); await p.viewport(w, h, mobile, mobile ? 2 : 1); await signIn(p, `Voice ${label}`); await p.theme(theme);
      await p.eval(fakeDevice);
      await until(p, `!!document.querySelector('[aria-label="Voice input"]')`, 'mic');
      check(await p.eval(`!!document.querySelector('[aria-label="Start voice conversation"]')`), `${label}/${theme}: both voice buttons default on`);
      check(await hitArea(p, '[aria-label="Voice input"]') && await hitArea(p, '[aria-label="Start voice conversation"]'), `${label}/${theme}: mic and conversation 44px rects and hit areas`);
      if (!mobile) {
        await p.eval(`document.documentElement.dataset.density = 'compact'`);
        check(await hitArea(p, '[aria-label="Voice input"]') && await hitArea(p, '[aria-label="Start voice conversation"]'), `${label}/${theme}: compact voice controls retain 44px hit areas`);
      }
      const cfg = await p.eval(apiCall('getVoice', ''));
      check(cfg.engine === 'auto' && !cfg.keep_audio && !cfg.openai_key, `${label}/${theme}: private default without recordings or paid key`);
      await p.eval(`__mod('lib/store.ts').then(m => m.setState('server', { ...m.state.server, voice_engine: undefined, voice: true }))`);
      check(await p.eval(`!!document.querySelector('[aria-label="Voice input"]') && !document.querySelector('[aria-label="Start voice conversation"]')`), `${label}/${theme}: older server offers dictation only`);
      await p.eval(`__mod('lib/store.ts').then(m => m.setState('server', { ...m.state.server, voice_engine: 'auto', voice: false }))`);
      await p.click('[aria-label="Voice input"]'); await until(p, phase('listening'), 'dictation starts');
      check(await hitArea(p, '.voice-status button'), `${label}/${theme}: Cancel retains 44px hit area`);
      await p.eval(`__words('A live private transcript')`);
      check(await p.eval(`document.querySelector('.composer textarea').value === 'A live private transcript'`), `${label}/${theme}: interim words in editable composer`);
      await p.key('Enter', 'Enter', 0, 13); await until(p, `!document.querySelector('.voice-status')`, 'dictation ends');
      check(await p.eval(`document.querySelector('.composer textarea').value === 'A live private transcript'`), `${label}/${theme}: dictation reviews before sending`);
      await p.eval(`__mod('lib/workspace.ts').then(m => m.setDraft(m.workspace.focused(), ''))`);
      await talk(p); await until(p, phase('listening'), 'conversation starts');
      await p.eval(`__words('Please tell me a short story about the moon.', true)`);
      await until(p, `__voice.utterances.length > 0`, 'answer spoken');
      check(await p.eval(`!!document.querySelector('.composer-dock .voice-status')`), `${label}/${theme}: voice survives hero to normal chat`);
      check(await p.eval(`__voice.utterances.every(t => !t.includes('thinking'))`), `${label}/${theme}: speaks answer, not reasoning`);
      check(await hitArea(p, '.voice-status button:not([aria-label])'), `${label}/${theme}: Interrupt has a 44px hit area`);
      const before = await p.eval(`__voice.stopped`);
      const spoken = await p.eval(`__voice.utterances.at(-1)`);
      await p.eval(`__words(${JSON.stringify(spoken)})`);
      check(await p.eval(`__voice.stopped === ${before}`), `${label}/${theme}: echo does not interrupt`);
      await p.eval(`__words('Actually stop, I have another question')`);
      check(await p.eval(`__voice.stopped > ${before} && !__voice.playing`), `${label}/${theme}: talking cancels speech immediately`);
      check(await p.eval(`${phase('paused')} && document.querySelector('.voice-label').textContent.startsWith('Paused') && +document.querySelector('.voice-mark').style.getPropertyValue('--voice-level') === 0`), `${label}/${theme}: words over the reply show a still Paused mark`);
      await p.shot(`${SHOTS}/voice-${label}-${theme}.png`);
      check(await p.eval(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('.voice-status').getBoundingClientRect().right <= innerWidth + 1`), `${label}/${theme}: status fits viewport`);
      check(await hitArea(p, '.voice-status button'), `${label}/${theme}: End retains 44px hit area`);
      await p.click('[aria-label="End voice conversation"]');
      check(await p.eval(`!document.querySelector('.voice-status') && __voice.cancels > 0`), `${label}/${theme}: End releases recognizer`);
      const requests = await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: {} }))`);
      check(requests.requests.length === 0, `${label}/${theme}: offline device sends no audio or speech requests`);
      // (Pressed twice, End starts nothing: for a second nothing listens there.)
      await until(p, `!!document.querySelector('[aria-label="Voice input"]:enabled')`, 'the microphone after End');
      await p.click('[aria-label="Voice input"]'); await until(p, phase('listening'), 'second dictation');
      const canceled = await p.eval(`__voice.cancels`);
      await p.eval(`__mod('lib/workspace.ts').then(m => m.setPaneContent(m.workspace.focused(), { type: 'chat', draft: {} }))`);
      await until(p, `__voice.cancels > ${canceled}`, 'chat switch cancels microphone');
      check(await p.eval(`!document.querySelector('.voice-status')`), `${label}/${theme}: switching chats ends voice`);
      await p.click('[aria-label="Voice input"]'); await until(p, phase('listening'), 'third dictation');
      await p.eval(`document.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pagehide'))`);
      check(await p.eval(`!document.querySelector('.voice-status')`), `${label}/${theme}: leaving the page ends voice`);
      check(p.errors.length === 0, `${label}/${theme}: no browser errors (${p.errors.join(', ')})`);
      await p.close();
    }
  }
  await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
  const p = await device(); await signIn(p, 'Voice server fallback');
  // Never start a recognizer that doesn't prove processLocally availability.
  await p.eval(`window.SpeechRecognition = class { start() { throw Error('Cloud speech started'); } };
    window.AudioContext = class extends AudioContext { createMediaStreamSource() { const osc = this.createOscillator(), gain = this.createGain(); gain.gain.value = window.__routeCheckQuiet ? 0 : .05; window.__voiceGain = gain; osc.connect(gain); osc.start(); return gain; } };
    window.__voiceTracks = []; const media = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => { const stream = await media(...args); __voiceTracks.push(...stream.getTracks()); return stream; };`);
  const prep = (state) => p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: { preparation: ${JSON.stringify(state)} } }))`);
  await prep('getting_ready');
  await p.click('[aria-label="Voice input"]');
  await until(p, `document.querySelector('.voice-status')?.textContent.includes('Getting voice ready')`, 'first tap waits for preparation');
  check(await p.eval(`__voiceTracks.length === 0`), 'no microphone tracks while waiting');
  await p.key('Escape', 'Escape', 0, 27);
  await prep('ready'); await sleep(1200);
  check(await p.eval(`__voiceTracks.length === 0 && !document.querySelector('.voice-status')`), 'Cancel prevents a delayed microphone start');
  const readyNote = `document.querySelector('.voice-label')?.textContent === 'Voice is ready. Tap the mic to start.'`;
  const waitForPrep = async () => {
    await prep('getting_ready');
    await p.click('[aria-label="Voice input"]');
    await until(p, `document.querySelector('.voice-status')?.textContent.includes('Getting voice ready')`, 'tap waits');
  };
  for (const [reason, words] of [['offline', 'a connection'], ['metered', 'an unmetered connection'], ['low_disk', 'free space']]) {
    await prep(reason);
    await p.click('[aria-label="Voice input"]');
    await until(p, `document.querySelector('.voice-status')?.textContent.includes('waiting for ${words}')`, reason);
    await prep('ready');
    await until(p, readyNote, `ready after ${reason}`);
    check(await p.eval(`__voiceTracks.length === 0 && !!document.querySelector('[aria-label="Voice input"]')`), `${reason} needs a new tap`);
  }
  await waitForPrep();
  await p.eval(`Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange'))`);
  await prep('ready'); await sleep(1200);
  check(await p.eval(`__voiceTracks.length === 0 && !document.querySelector('.voice-status')`), 'a hidden tab cancels the tap');
  await p.eval(`delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))`);
  await waitForPrep();
  await p.eval(`document.hasFocus = () => false`);
  await prep('ready');
  await until(p, readyNote, 'ready after switching windows');
  check(await p.eval(`__voiceTracks.length === 0`), 'an unfocused window needs a new tap');
  await p.eval(`delete document.hasFocus`);
  await waitForPrep();
  await p.eval(`window.__now = Date.now; Date.now = () => __now() + 90000`);
  await prep('ready');
  await until(p, readyNote, 'ready at 90 seconds');
  check(await p.eval(`__voiceTracks.length === 0`), 'ready at 90 seconds needs a new tap');
  await p.eval(`Date.now = __now`);
  // The grant arrives before the visibilitychange event reaches the page.
  await p.eval(`const open = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = async (...args) => {
      navigator.mediaDevices.getUserMedia = open;
      const stream = await open(...args);
      Object.defineProperty(document, 'visibilityState', {value:'hidden', configurable:true});
      return stream;
    }`);
  await p.click('[aria-label="Voice input"]');
  await until(p, `__voiceTracks.length > 0 && (${readyNote} || ${phase('listening')})`, 'permission answered in background');
  check(await p.eval(`${readyNote} && __voiceTracks.every(t => t.readyState === 'ended')`), 'a hidden page releases the new microphone tracks');
  await p.eval(`delete document.visibilityState; __voiceTracks.length = 0`);
  await waitForPrep();
  await sleep(5000);
  await prep('ready');
  await until(p, phase('listening'), 'same tap starts the microphone when ready after five seconds');
  check(await p.eval(`__voiceTracks.length === 1`), 'ready after five seconds opens the mic once');
  await sleep(4000);
  await p.eval(`__mod('lib/store.ts').then(m => { const original = m.api.transcribe; m.api.transcribe = async (...args) => { window.__sttPending = true; await new Promise(resolve => { window.__finishStt = resolve; }); m.api.transcribe = original; return original(...args); }; })`);
  await p.key('Enter', 'Enter', 0, 13);
  await until(p, `window.__sttPending && ${phase('sending')}`, 'transcription pending');
  check(await p.eval(`!document.querySelector('.voice-status').hasAttribute('data-mic') && __voiceGain.context.state === 'closed' && __voiceTracks.length > 0 && __voiceTracks.every(track => track.readyState === 'ended')`), 'dictation microphone tracks are released during transcription');
  await p.eval(`__finishStt()`);
  await until(p, `!document.querySelector('.voice-status')`, 'server transcription');
  const canceledCall = await p.eval(`__mod('lib/store.ts').then(async m => { const abort = new AbortController(); const pending = m.api.transcribe('AAAA', 'audio/wav', 'server', true, abort.signal); abort.abort(); let canceled = false; try { await pending; } catch (e) { canceled = e.name === 'AbortError'; } await m.api.hello(); const fixture = await m.call({ method: 'mock_voice', params: {} }); return { canceled, sent: fixture.requests.some(r => r.method === 'cancel_voice' && r.operation), alive: !!m.state.server }; })`);
  check(canceledCall.canceled && canceledCall.sent && canceledCall.alive, 'Stop sends operation cancellation while chat connection stays open');
  const server = await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: {} }))`);
  check(!server.requests.some(r => r.method === 'install_voice'), 'first tap does not request a separate download');
  check(server.requests.some(r => r.method === 'transcribe' && r.wav && r.mime === 'audio/wav'), 'server input is real 16 kHz WAV capture');
  check(server.requests.every(r => !r.engine || r.engine === 'server'), 'automatic fallback never uses a paid provider');
  check(server.config.kept === 0, 'default server speech does not keep recordings');
  const privateRejected = await p.eval(`__mod('lib/store.ts').then(async m => { try { await m.api.transcribe('AAAA', 'audio/wav', 'openai'); return false; } catch { return true; } })`);
  check(privateRejected, 'server rejects paid route in Automatic');
  await p.eval(`__mod('lib/workspace.ts').then(m => m.setDraft(m.workspace.focused(), ''))`);
  // The microphone and the reply are separately measurable, like a call
  // with headphones. A bare Audio stub provides no echo reference.
  await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: { stream: true } }))`);
  await p.eval(`window.__audio = { played: 0, paused: 0, discarded: 0, urls: [] };
    window.Audio = class { constructor(url) {
      __audio.urls.push(url);
      return __audio.player = Object.assign(document.createElement('audio'), {
        play() { __audio.played++; this.onplaying?.(); return Promise.resolve(); }, pause() { __audio.paused++; }, removeAttribute() { __audio.discarded++; }, load() {}
      });
    }};
    AudioContext.prototype.createMediaElementSource = function () {
      const osc = this.createOscillator(), gain = this.createGain(); gain.gain.value = .06;
      osc.connect(gain); osc.start(); return gain;
    };`);
  await talk(p); await until(p, phase('listening'), 'server conversation'); await sleep(1100);
  await p.eval(`__voiceGain.gain.value = 0`);
  await until(p, `__audio.played > 0`, 'Piper answer playback');
  const spokenServer = await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: {} }))`);
  check(spokenServer.requests.some(r => r.method === 'speak' && r.engine === 'server'), 'server conversation plays private Piper speech');
  check(await p.eval(`__audio.urls.every(u => u.startsWith('blob:'))`), 'playback uses revocable local blob URLs');
  // A short loud burst cannot stop playback even if the live decoder guesses words.
  await sleep(1800); await p.eval(`__voiceGain.gain.value = .15`);
  await sleep(220); await p.eval(`__voiceGain.gain.value = 0`);
  await sleep(1900);
  check(await p.eval(`__audio.paused === 0 && __audio.discarded === 0 && ${phase('speaking')}`), 'a short sound alone neither pauses nor discards the answer');
  await p.eval(`__voiceGain.gain.value = .15`);
  await sleep(1400);
  check(await p.eval(`__audio.paused === 0 && __audio.discarded === 0 && ${phase('speaking')}`), 'a steady tone never holds the answer');
  await p.eval(`__voiceGain.gain.value = 0`);
  await sleep(1900);
  // The same volume in syllables should make room for the person.
  await p.eval(`{
    const at = __voiceGain.context.currentTime;
    for (let i = 0; i < 20; i++) {
      __voiceGain.gain.setValueAtTime(.15, at + i * .24);
      __voiceGain.gain.setValueAtTime(.015, at + i * .24 + .16);
    }
  }`);
  await until(p, `__audio.paused > 0`, 'sustained overlap pauses playback');
  check(await p.eval(`__audio.discarded === 0`), 'the reply is held, not discarded before final words');
  const held = await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: {} }))`);
  await sleep(650); await p.eval(`__voiceGain.gain.cancelScheduledValues(0); __voiceGain.gain.value = 0`);
  await until(p, `__audio.discarded > 0`, 'recognized server interruption');
  check(await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: {} })).then(v => v.requests.slice(${held.requests.length}).some(r => r.method === 'listen_end'))`), 'a corroborated final interrupts server playback');
  await p.click('[aria-label="End voice conversation"]');
  await p.eval(`__mod('lib/workspace.ts').then(m => m.setDraft(m.workspace.focused(), ''))`);
  await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('voice'))`);
  await until(p, `!!document.querySelector('#set-voice .disclosure')`, 'voice settings');
  await p.eval(`document.querySelector('#set-voice .disclosure').click()`);
  await until(p, `!!document.querySelector('[aria-label="Where speech is handled"]')`, 'speech route');
  await p.eval(`(() => { const s = document.querySelector('[aria-label="Where speech is handled"]'); s.value = 'openai'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await p.eval(`document.querySelector('#set-voice form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))`);
  await until(p, `document.querySelector('#set-voice .form-error')?.textContent.includes('Save your OpenAI API key')`, 'missing key validation');
  check((await p.eval(apiCall('getVoice', ''))).engine === 'auto', 'OpenAI cannot be selected without saved API key');
  await p.eval(`(() => { const s = document.querySelector('[aria-label="Where speech is handled"]'); s.value = 'openrouter'; s.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#set-voice form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); })()`);
  await until(p, `document.querySelector('#set-voice .form-error')?.textContent.includes('Save your OpenRouter API key')`, 'missing OpenRouter key validation');
  check((await p.eval(apiCall('getVoice', ''))).engine === 'auto', 'OpenRouter cannot be selected without a saved key');
  await p.eval(`(() => { const s = document.querySelector('[aria-label="Where speech is handled"]'); s.value = 'service'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(p, `!!document.querySelector('#set-voice input[type=password]')`, 'service key field');
  await p.eval(`__mod('lib/store.ts').then(m => { const original = m.api.saveVoice; m.api.saveVoice = async (config, key) => { window.__submittedKey = key; await new Promise(resolve => { window.__finishSave = resolve; }); m.api.saveVoice = original; return original(config, key); }; const model = [...document.querySelectorAll('#set-voice label')].find(label => label.querySelector('.field-label')?.textContent === 'Model').querySelector('input'); model.value = 'fixture-model'; model.dispatchEvent(new Event('input', { bubbles: true })); const address = document.querySelector('#set-voice input[placeholder="http://127.0.0.1:8080/v1"]'); address.value = 'http://127.0.0.1:8080/v1'; address.dispatchEvent(new Event('input', { bubbles: true })); const key = document.querySelector('#set-voice input[type=password]'); key.value = 'fixture-submitted-key'; key.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#set-voice form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); })`);
  await until(p, `!!window.__finishSave`, 'held settings save');
  await p.eval(`(() => { const key = document.querySelector('#set-voice input[type=password]'); key.value = 'fixture-replacement-key'; key.dispatchEvent(new Event('input', { bubbles: true })); __finishSave(); })()`);
  await until(p, `document.querySelector('#set-voice button[type=submit]')?.disabled === false`, 'replacement key stays dirty');
  check(await p.eval(`__submittedKey === 'fixture-submitted-key' && document.querySelector('#set-voice input[type=password]').value === 'fixture-replacement-key'`), 'Save clears only submitted key, preserving replacement draft and baseline');
  await p.eval(`document.querySelector('#set-voice form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))`);
  await until(p, `document.querySelector('#set-voice input[type=password]')?.value === '' && !!document.querySelector('#set-voice form') && !document.querySelector('#set-voice .form-actions')`, 'submitted replacement becomes clean');
  check(true, 'unchanged submitted key clears and Save baseline is clean');
  await p.eval(`(() => { const s = document.querySelector('[aria-label="Where speech is handled"]'); s.value = 'off'; s.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#set-voice form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); })()`);
  await until(p, `__mod('lib/store.ts').then(m => m.state.server.voice_engine === 'off')`, 'Off saved');
  await p.key('Escape', 'Escape', 0, 27); await sleep(250);
  // The interruption can already have started another turn in the old chat.
  await p.eval(`__mod('lib/workspace.ts').then(m => m.setPaneContent(m.workspace.focused(), {type:'chat', sessionId:null, draft:{}}))`);
  await until(p, `!!document.querySelector('.composer [aria-label="Send"]:disabled')`, 'empty chat with voice off');
  check(await p.eval(`!!document.querySelector('[aria-label="Voice input"]') && !document.querySelector('.voice-call')`), 'Off keeps the microphone for explicit setup but offers no conversation');
  await p.click('[aria-label="Voice input"]'); await until(p, `!!document.querySelector('.voice-choice')`, 'voice off choice');
  check(await p.eval(`document.querySelector('.voice-choice').textContent.includes('Voice is off')`), 'Off offers private choices before any capture');
  await p.clickText('.voice-choice button', 'Not now');
  await p.eval(`__mod('lib/store.ts').then(async m => { await m.call({ method: 'mock_voice', params: { openai_key: true } }); const c = await m.api.getVoice(); await m.api.saveVoice({ ...c, engine: 'openai' }); m.setState('server', await m.api.hello()); })`);
  await p.click('[aria-label="Voice input"]'); await until(p, phase('listening'), 'explicit OpenAI mock choice'); await sleep(3300);
  await p.key('Enter', 'Enter', 0, 13); await until(p, `!document.querySelector('.voice-status')`, 'OpenAI mock transcription');
  const cloud = await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: {} }))`);
  check(cloud.requests.filter(r => r.method === 'transcribe' && r.engine === 'openai').length === 1, 'explicit saved-key choice sends one cloud transcription (mock only)');
  check(!cloud.requests.some(r => r.engine === 'openai' && r.partial), 'cloud choice never uses repeated paid live-word requests');
  await p.eval(`__mod('lib/store.ts').then(async m => { await m.call({ method: 'mock_voice', params: { openrouter_key: true } }); const c = await m.api.getVoice(); await m.api.saveVoice({ ...c, engine: 'openrouter', openrouter_voice: 'george' }); m.setState('server', await m.api.hello()); });`);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.setDraft(m.workspace.focused(), ''))`);
  const played = await p.eval(`__audio.played`);
  await talk(p); await until(p, phase('listening'), 'OpenRouter conversation'); await sleep(1100);
  await p.eval(`__voiceGain.gain.value = 0`);
  await until(p, `__audio.played > ${played}`, 'OpenRouter answer MP3 playback');
  const router = await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: {} }))`);
  check(router.requests.filter(r => r.method === 'transcribe' && r.engine === 'openrouter').length === 1 && !router.requests.some(r => r.engine === 'openrouter' && r.partial), 'OpenRouter conversation transcribes once, with no paid partials');
  check(router.requests.some(r => r.method === 'transcribe' && r.engine === 'openrouter' && r.language === 'en'), 'cloud input carries a device-language hint without changing shared settings');
  check(router.requests.some(r => r.method === 'speak' && r.engine === 'openrouter' && r.voice === 'george'), 'OpenRouter conversation uses the saved voice for speech');
  await p.click('[aria-label="End voice conversation"]');
  const peer = await wsClient('Voice settings on another device');
  try {
    const config = (await peer.rpc('get_voice')).result;
    await p.eval(`__mod('lib/workspace.ts').then(m => m.setPaneContent(m.workspace.focused(), {type:'chat', sessionId:null, draft:{}}))`);
    // Route changes are checked on a quiet open microphone, not in a turn
    // started by the fixture's continuous tone.
    await p.eval(`window.__routeCheckQuiet = true`);
    for (const [from, to] of [['openrouter', 'server'], ['server', 'off']]) {
      await until(p, `__mod('lib/store.ts').then(m => m.state.server.voice_engine === '${from}')`, `listening device has applied the ${from} route`);
      const call = 'button[aria-label="Start voice conversation"]:enabled';
      await until(p, `!!document.querySelector(${JSON.stringify(call)})`, 'voice ready on the listening device');
      const firstTrack = await p.eval(`__voiceTracks.length`);
      // The prior voice screen can still be closing over this button.
      await p.eval(`document.querySelector(${JSON.stringify(call)}).click()`);
      await until(p, phase('listening'), `capture on ${from}`);
      const res = await peer.rpc('save_voice', { config: { ...config, engine: to } });
      check(res.result?.engine === to, `other device saves ${to}`);
      await until(p, `!document.querySelector('.voice-status')`, `remote ${to} ends capture`);
      check(await p.eval(`__voiceTracks.length > ${firstTrack} && __voiceTracks.slice(${firstTrack}).every(t => t.readyState === 'ended')`), `remote ${to} releases all microphone tracks`);
    }
    await peer.rpc('save_voice', { config });
    await until(p, `__mod('lib/store.ts').then(m => m.state.server.voice_engine === 'openrouter')`, 'peer restores the fixture route');
  } finally { peer.close(); await p.eval(`window.__routeCheckQuiet = false`); }
  const beforeDeviceChange = await p.eval(`__voiceTracks.length`);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.setPaneContent(m.workspace.focused(), {type:'chat', sessionId:null, draft:{}}))`);
  // After restoring the route, let the previous voice screen close before the real pointer click.
  await until(p, `(async () => {
    const b = document.querySelector('button[aria-label="Start voice conversation"]:enabled');
    if (!b) return false;
    const first = b.getBoundingClientRect();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const r = b.getBoundingClientRect();
    return r.x === first.x && r.y === first.y && b.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
  })()`, 'empty chat ready for the audio device change');
  await talk(p); await until(p, phase('listening'), 'voice before audio route change');
  // What a desktop does whenever the microphone opens: the device list changes and nothing went away.
  await p.eval(`(() => { let list = [{ kind: 'audiooutput', deviceId: 'speaker' }, { kind: 'audiooutput', deviceId: 'headphones' }, { kind: 'audioinput', deviceId: 'mic' }];
    navigator.mediaDevices.enumerateDevices = async () => list;
    window.__unplug = () => { list = list.filter(d => d.deviceId === 'speaker' || d.kind !== 'audiooutput'); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); };
    window.__profile = () => { list = list.map(d => d.deviceId === 'headphones' ? { kind: 'audiooutput', deviceId: 'headset' } : d); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); };
    navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
  await sleep(1800);
  check(await p.eval(`${phase('listening')} && __voiceTracks.slice(${beforeDeviceChange}).some(t => t.readyState === 'live')`), 'a device change with nothing lost keeps voice on');
  // Past the first seconds: a headset that only switches profile keeps voice on, unplugged headphones end it.
  await sleep(3200);
  await p.eval(`__profile()`); await sleep(1800);
  check(await p.eval(`${phase('listening')} && __voiceTracks.slice(${beforeDeviceChange}).some(t => t.readyState === 'live')`), 'a headset changing profile keeps voice on');
  await p.eval(`__unplug()`);
  await until(p, `!document.querySelector('.voice-status')`, 'voice ends when a sound output goes away');
  check(await p.eval(`__voiceTracks.slice(${beforeDeviceChange}).length > 0 && __voiceTracks.every(t => t.readyState === 'ended')`), 'a lost sound output ends voice and releases the microphone');
  await p.close();
  for (const [label, w, h, mobile] of [['desktop', 1440, 900, false], ['phone', 344, 812, true], ['fold', 841, 701, true]]) for (const theme of ['dark', 'light']) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const s = await device(); await s.viewport(w, h, mobile, mobile ? 2 : 1); await signIn(s, `Router ${label}`); await s.theme(theme);
    await s.eval(`window.SpeechRecognition = class {}; window.__preview = { played: 0, paused: 0 }; window.Audio = class { play() { __preview.played++; return Promise.resolve(); } pause() { __preview.paused++; } removeAttribute() {} load() {} }; __mod('lib/store.ts').then(async m => { await m.call({ method: 'mock_voice', params: { openrouter_key: true, live: false } }); });`);
    await s.eval(`__mod('lib/ui.ts').then(m => m.openSettings('voice'))`);
    await until(s, `!!document.querySelector('#voice-recognition .voice-state')`, 'saved speech summary');
    check((await s.eval(apiCall('getVoice', ''))).engine === 'auto' && !await s.eval(`!!document.querySelector('[data-voice-preview]')`), `${label}/${theme}: opening settings leaves Automatic with no paid preview`);
    await s.eval(`document.querySelector('#set-voice .disclosure').click()`);
    await s.eval(`(() => { const e = document.querySelector('[aria-label="Where speech is handled"]'); e.value = 'openrouter'; e.dispatchEvent(new Event('change', { bubbles: true })); const v = document.querySelector('[aria-label="OpenRouter voice"]'); v.value = 'george'; v.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    // DOM activation keeps this functional check independent of animated modal
    // scroll positioning. A separate hit-area assertion covers the control size.
    check((await s.eval(apiCall('getVoice', ''))).engine === 'auto' && !await s.eval(`!!document.querySelector('[data-voice-preview]')`), `${label}/${theme}: drafting paid speech cannot start a preview or change the route`);
    await s.eval(`document.querySelector('#set-voice .sticky-actions button').click()`);
    await until(s, `!!document.querySelector('[data-voice-preview]:enabled') && !document.querySelector('#set-voice .sticky-actions')`, 'saved OpenRouter voice');
    await s.eval(`(() => { for (const [name, value, event] of [['OpenRouter voice', 'sarah', 'change'], ['Speech language', 'fr', 'change']]) { const e = document.querySelector('[aria-label="' + name + '"]'); e.value = value; e.dispatchEvent(new Event(event, { bubbles: true })); } document.querySelector('[data-voice-preview]').click(); })()`);
    await until(s, `__preview.played === 1`, 'explicit short voice preview');
    const preview = await s.eval(`__mod('lib/store.ts').then(m => m.call({method:'mock_voice', params:{}}))`);
    check(preview.config.openrouter_voice === 'george' && preview.config.language !== 'fr' && preview.requests.at(-1)?.voice === 'george', `${label}/${theme}: preview uses saved voice and does not save either draft`);
    await s.eval(`(() => { const b = document.querySelector('#set-voice [data-voice-preview]'); if (b.textContent !== 'Stop') throw Error('the preview button says ' + b.textContent); b.click(); })()`);
    check(await s.eval(`__preview.paused > 0 && document.documentElement.scrollWidth <= innerWidth`), `${label}/${theme}: preview stops and settings fit`);
    await s.eval(`(() => { const b = document.querySelector('.settings-body'); const e = document.querySelector('[aria-label="OpenRouter voice"]'); b.dispatchEvent(new WheelEvent('wheel')); b.scrollTop += e.getBoundingClientRect().top - b.getBoundingClientRect().top - b.clientHeight / 2; })()`);
    await sleep(300);
    check(await hitArea(s, '[aria-label="OpenRouter voice"]', mobile ? 44 : 32), `${label}/${theme}: voice choice keeps a hit area for a finger, or a mouse`);
    await s.shot(`${SHOTS}/voice-settings-${label}-${theme}.png`);
    // The other voice and language were only drafted: Settings asks before they are lost.
    await s.key('Escape', 'Escape', 0, 27);
    await until(s, `[...document.querySelectorAll('.modal h2')].some(h => h.textContent === 'Discard changes?')`, 'the question before the drafts are lost');
    await s.clickText('.dialog-actions button', 'Discard changes');
    await until(s, `!document.querySelector('.settings-body')`, 'Settings closed');
    check((await s.eval(apiCall('getVoice', ''))).openrouter_voice === 'george', `${label}/${theme}: drafts that were discarded changed nothing`);
    await s.rested();
    await s.eval(`__mod('lib/store.ts').then(async m => { await m.api.saveVoice({ ...await m.api.getVoice(), engine: 'off' }); m.setState('server', 'voice_engine', 'off'); window.__micStarts = 0; const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = (...args) => { __micStarts++; return original(...args); }; })`);
    await until(s, `!document.querySelector('.voice-call')`, 'off removes the conversation button');
    await s.click('[aria-label="Voice input"]');
    await until(s, `!!document.querySelector('.voice-choice')`, 'off recovery inline choice');
    check(await s.eval(`__micStarts === 0 && document.querySelector('.voice-choice').textContent.includes('Voice is off')`), `${label}/${theme}: off entry offers choices without recording`);
    check(await hitArea(s, '.voice-choice .btn-primary'), `${label}/${theme}: one-tap OpenRouter choice keeps a 44px hit area`);
    await s.shot(`${SHOTS}/voice-choice-${label}-${theme}.png`);
    await s.clickText('.voice-choice button', 'Use OpenRouter (your key)');
    await until(s, phase('listening'), 'explicit engine choice starts listening');
    check(await s.eval(`__micStarts === 1 && !document.querySelector('.voice-choice, .composer.conversation')`), `${label}/${theme}: one choice starts the original dictation once`);
    await s.click('.voice-status button');
    await until(s, `!!document.querySelector('.voice-call')`, 'saved cloud voice restores conversations');
    check(!s.errors.length, `${label}/${theme}: voice settings have no browser errors`, s.errors); await s.close();
  }
  finish();
});
