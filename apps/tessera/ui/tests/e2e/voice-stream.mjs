import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const phase = name => `document.querySelector('.voice-status')?.dataset.phase === '${name}'`;
const settings = params => `__mod('lib/store.ts').then(m => m.call({method:'mock_voice', params:${JSON.stringify(params)}}))`;
const input = `(() => {
  window.SpeechRecognition = class {};
  const Native = AudioContext;
  window.__v = { tracks: [], starts: 0, stops: 0, gain: 0 };
  navigator.mediaDevices.getUserMedia = async () => {
    if (__v.denied) throw new DOMException('Permission denied', 'NotAllowedError');
    const track = Object.assign(new EventTarget(), { stop() { __v.stops++; } });
    __v.starts++; __v.tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };
  window.AudioContext = class extends Native {
    createMediaStreamSource() {
      const osc = this.createOscillator(), gain = this.createGain();
      gain.gain.value = __v.gain;
      __v.talk = value => { __v.gain = gain.gain.value = value; };
      osc.connect(gain); osc.start(); return gain;
    }
  };
})()`;

async function wire() {
  const [one, two, three] = [await wsClient("First speaker"), await wsClient("Second speaker"), await wsClient("Third speaker")];
  await one.rpc('mock_voice', { stream: true, stream_case: 'unicode' });
  const operation = '🌙'.repeat(32);
  const say = (op, language) => one.rpc('listen_start', { operation: op, language });
  check((await say(operation + 'a')).error?.code === 'bad_request' && (await say(operation, 'es')).error?.code === 'bad_request', 'live start rejects a 129-byte id and a non-English hint');
  const { result } = await say(operation, 'en-US');
  check(result?.sample_rate === 16000 && result?.chunk_ms === 100, 'live start returns the exact mono PCM format');
  check((await say(operation)).error?.code === 'busy', 'duplicate live id is busy');
  await two.rpc('listen_start', { operation });
  check((await three.rpc('listen_start', { operation })).error?.code === 'busy', 'a third simultaneous phrase is busy');
  await two.rpc('cancel_voice', { operation });
  const samples = Buffer.alloc(12800);
  for (let i = 0; i < samples.length; i += 2) samples.writeInt16LE(1800, i);
  const send = (seq, bytes) => one.rpc('listen_audio', { operation, seq, audio: bytes.toString('base64') });
  check((await send(0, samples)).result === null && (await send(1, samples)).result === null, '400 ms chunks admit in order with a null reply');
  await sleep(60);
  check((await send(2, Buffer.alloc(7040))).result === null, 'a pause admits as audio without closing the phrase');
  await sleep(30);
  const events = one.events.filter(e => e.type === 'listen_words');
  const settles = events.at(-1);
  check(events.length >= 2 && !Object.hasOwn(events[0], 'endpoint') && settles?.endpoint === true && !/[.!?]/.test(settles.text) && settles.operation === operation && settles.text.slice(0, settles.stable) === '🌙 Please tell me ' && settles.stable === 18, 'private words count UTF-16 code units and omit endpoint until a pause');
  check(!two.events.some(e => e.type === 'listen_words') && !three.events.some(e => e.type === 'listen_words'), 'no other connection receives the live words');
  const final = await one.rpc('listen_end', { operation });
  check(final.result?.engine === 'server' && final.result.text.endsWith('the moon'), 'endpoint is advisory and listen_end returns the existing Transcript');
  check(final.result?.refined === false, 'live words without refinement are not a second hearing');
  await say(operation); await say('replacement');
  check((await send(0, samples)).error?.code === 'not_found', 'a replacement invalidates the old id');
  const gap = await one.rpc('listen_audio', { operation: 'replacement', seq: 1, audio: samples.toString('base64') });
  check(gap.error?.code === 'bad_request' && (await one.rpc('listen_end', { operation: 'replacement' })).error, 'a sequence gap drops its phrase');
  await one.rpc('mock_voice', { stream_case: 'busy-start' });
  check((await say('busy')).error?.code === 'busy', 'busy at start leaves no live operation');
  for (const [kind, code] of [['busy-end', 'busy'], ['fail-end', 'provider']]) {
    await one.rpc('mock_voice', { stream_case: kind }); await say(operation);
    await send(0, samples);
    check((await one.rpc('listen_end', { operation })).error?.code === code, `${kind} rejects the live final`);
    check((await send(1, samples)).error?.code === 'not_found', `${kind} retires the phrase`);
  }
  await one.rpc('mock_voice', { stream_case: 'busy' }); await say(operation);
  await send(0, samples);
  check((await send(1, samples)).error?.code === 'busy' && (await send(2, samples)).error?.code === 'not_found', 'busy audio retires the phrase');
  await one.rpc('mock_voice', { stream_case: 'near-limit' }); await say(operation);
  check((await send(0, samples)).result === null && (await send(1, Buffer.alloc(2))).error?.code === 'bad_request', 'accepts exactly two minutes, rejects one sample over');
  check((await one.rpc('listen_end', { operation })).error?.code === 'not_found', 'over-limit audio retires the phrase');
  one.close(); two.close(); three.close();
}

async function ownership() {
  const p = await device(); await signIn(p, 'Voice owner');
  await p.eval(settings({ stream: true })); await p.eval(input);
  const id = await p.eval(`__mod('lib/store.ts').then(async m => (await m.api.createSession({title: 'Other chat'})).id)`);
  await p.click('[aria-label="Start voice conversation"]');
  await p.waitFor(phase('listening'));
  await p.eval('__v.talk(.12)'); await p.waitFor(`document.querySelector('.voice-words')?.textContent.length > 3`);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(id)}, {pane: m.workspace.focused()}))`);
  await sleep(200);
  check(await p.eval(`__v.starts === 1 && __v.stops === 1 && !document.querySelector('.voice-status') && !document.querySelector('.composer textarea')?.value`), 'speech in a blank tile never follows an opened chat');
  await p.close();
}

run(async () => {
  if (!process.env.VOICE_WIRE_ONLY) await ownership();
  if (process.env.VOICE_OWNERSHIP_ONLY) return finish();
  await mock('/__mock/reset');
  await wire();
  if (process.env.VOICE_WIRE_ONLY) return finish();
  for (const kind of ['long', 'busy', 'stall', 'drop', 'hidden', 'removed', 'tiles', 'denied']) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device(); await p.viewport(750, 832, true, 2.625); await signIn(p, `Voice ${kind}`);
    await p.eval(settings({ stream: true, stream_case: ['long', 'busy', 'stall'].includes(kind) ? kind : 'words' }));
    await p.eval(input);
    if (kind === 'tiles') {
      await p.eval(`__mod('lib/workspace.ts').then(m => m.splitPane('right'))`);
      await p.waitFor(`document.querySelectorAll('.pane').length === 2`);
    }
    if (kind === 'denied') await p.eval('__v.denied = true');
    const selector = '.pane.focused [aria-label="Start voice conversation"]';
    await p.click(selector);
    if (kind === 'denied') {
      await p.waitFor(`document.querySelector('.toast-error')?.textContent.includes('permission was denied')`);
      check(await p.eval(`__v.starts === 0 && !document.querySelector('.voice-status')`), 'permission refusal leaves no microphone or active mark');
    } else {
      await p.waitFor(phase('listening'));
      check(await p.eval(`document.querySelector('.voice-status')?.hasAttribute('data-mic') && __v.starts === 1`), `${kind}: mic opens only after tap and mark agrees`);
      if (kind === 'long') {
        await p.waitFor(`${settings({})}.then(v => v.requests.some(r => r.method === 'listen_start'))`);
        const idle = await p.eval(settings({}));
        check(!idle.requests.some(r => r.method === 'listen_audio'), 'opens a private decoder without sending quiet microphone audio');
        const peer = await wsClient('Other conversation');
        let leaked = false;
        peer.ws.addEventListener('message', e => { if (JSON.parse(e.data).event?.type === 'listen_words') leaked = true; });
        await p.eval(`window.__forming = []; const words = document.querySelector('.voice-words'); window.__wordsBefore = words.getBoundingClientRect().height; new MutationObserver(() => { __forming.push(words.textContent); }).observe(words,{subtree:true,childList:true,characterData:true}); __v.talk(.12);`);
        await p.waitFor(`document.querySelector('.voice-words').textContent.length > 200`);
        check(await p.eval(`document.querySelector('.voice-settled').textContent === 'Please tell me ' && __forming.some(t => t.includes('short store')) && document.querySelector('.voice-forming').textContent.includes('short story')`), 'words form, settle, and correct without replacing the settled prefix');
        check(await p.eval(`(() => {const w = document.querySelector('.voice-words'); return w.scrollHeight > w.clientHeight && w.scrollHeight - w.clientHeight - w.scrollTop < 3 && w.getBoundingClientRect().height === __wordsBefore && w.scrollWidth <= w.clientWidth;})()`), 'long speech scrolls to its newest words without resizing the composer');
        check(!leaked, 'live words stay on the speaking connection');
        peer.close();
        const streaming = (await p.eval(settings({}))).requests.filter(r => r.method === 'listen_audio');
        check(streaming.length >= 3 && streaming[0].bytes === 3200 && streaming.every((r, i) => r.seq === i && r.bytes >= 3200 && r.bytes <= 12800 && r.bytes % 3200 === 0), 'live PCM starts with 100 ms and catches up in ordered batches of up to 400 ms');
        await p.eval('__v.talk(0)');
        await p.waitFor(`__mod('lib/store.ts').then(m => Object.values(m.state.sessions).some(s => s.entries.some(e => e.kind === 'user' && e.content?.[0]?.text === 'Please tell me a short story about the moon'))) `);
        const { requests } = await p.eval(settings({}));
        const chunks = requests.filter(r => r.method === 'listen_audio');
        check(chunks.length >= streaming.length && chunks.every((r, i) => r.seq === i && r.bytes > 0 && r.bytes <= 12800 && r.bytes % 2 === 0), 'live audio keeps order and flushes a bounded final PCM tail');
        check(requests.filter(r => r.method === 'listen_end').length === 1 && !requests.some(r => r.method === 'transcribe'), 'one streaming final becomes the message without a duplicate clip');
      } else if (kind === 'busy' || kind === 'stall') {
        await p.eval('__v.talk(.12)'); await sleep(1400); await p.eval('__v.talk(0)');
        await p.waitFor(`${settings({})}.then(v => v.requests.some(r => r.method === 'transcribe'))`);
        const { requests } = await p.eval(settings({}));
        check(requests.filter(r => r.method === 'transcribe' && r.wav && !r.partial && r.engine === 'server').length === 1 && requests.some(r => r.method === 'cancel_voice') && !requests.some(r => r.method === 'listen_end'), `${kind}: bounded wait cancels live speech and sends one private fallback clip`);
      } else {
        await p.eval('__v.talk(.12)'); await p.waitFor(`document.querySelector('.voice-words')?.textContent.length > 3`);
        if (kind === 'drop') await mock('/__mock/drop');
        if (kind === 'hidden') await p.eval(`Object.defineProperty(document, 'hidden', {value: true}); document.dispatchEvent(new Event('visibilitychange'))`);
        if (kind === 'removed') await p.eval(`__v.tracks.at(-1).dispatchEvent(new Event('ended'))`);
        if (kind === 'tiles') {
          await p.click('.pane:not(.focused) [aria-label="Start voice conversation"]');
          await p.waitFor(`__v.starts === 2 && __v.stops === 1 && document.querySelectorAll('.voice-status[data-mic]').length === 1`);
          check(true, 'starting in the other tile releases the first microphone before replacing it');
          await p.click('[aria-label="End voice conversation"]');
        }
        await p.waitFor(`!document.querySelector('.voice-status') && __v.starts === __v.stops`);
        check(true, `${kind}: releases every fake track and removes the active mark`);
        if (kind === 'drop') {
          await p.waitFor(`__mod('lib/store.ts').then(m => m.state.ready)`);
          check(await p.eval(`__v.starts === 1 && document.querySelector('.composer textarea').value.includes('Please tell')`), 'reconnect never restarts the microphone and keeps the unsent words in the same chat');
        }
      }
    }
    check(!p.errors.length, `${kind}: no uncaught browser errors`, p.errors);
    await p.close();
  }
  finish();
});
