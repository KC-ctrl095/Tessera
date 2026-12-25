// Proves the real-call rig's loudspeaker loopback without a server: a tone
// played in one AudioContext (as the app's player) reaches the microphone
// track the page receives, stops with the tone, and stopping the track
// closes the loopback. Loopback only.
//   node tests/e2e/voice-real-loopback.mjs <chrome> <free port> <free CDP port>
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { observe } from './voice-real-observe.mjs';

const [chrome, port, cdpPort] = process.argv.slice(2);
if (!chrome || !/^\d+$/.test(port ?? '') || !/^\d+$/.test(cdpPort ?? '')) throw Error('Usage: voice-real-loopback.mjs <chrome> <port> <cdp port>');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const server = http.createServer((_, res) => res.end('<!doctype html><title>loop</title>')).listen(Number(port), '127.0.0.1');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'loopcheck-'));
// Twenty seconds of a silent microphone: anything heard is the loopback.
const wav = path.join(profile, 'silent.wav'), data = 48000 * 2 * 20, header = Buffer.alloc(44);
header.write('RIFF', 0); header.writeUInt32LE(36 + data, 4); header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
header.writeUInt32LE(48000, 24); header.writeUInt32LE(96000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data, 40);
fs.writeFileSync(wav, Buffer.concat([header, Buffer.alloc(data)]));
const browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${cdpPort}`, '--remote-debugging-address=127.0.0.1',
  `--user-data-dir=${profile}`, '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`,
  '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
let code = 1;
try {
  let info;
  for (let i = 0; i < 100 && !info; i++) { try { info = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json(); } catch { await sleep(100); } }
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let id = 0; const pending = new Map();
  ws.addEventListener('message', ({ data }) => { const m = JSON.parse(data); pending.get(m.id)?.(m); pending.delete(m.id); });
  const send = (method, params = {}, sessionId) => new Promise(r => { ws.send(JSON.stringify({ id: ++id, method, params, sessionId })); pending.set(id, r); });
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${observe.toString()})('echo', ${JSON.stringify({ gain: .6, delayMs: 40 })})` }, sessionId);
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/` }, sessionId);
  await sleep(800);
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.result.exceptionDetails) throw Error(JSON.stringify(r.result.exceptionDetails));
    return r.result.result.value;
  };
  const report = await evaluate(`(async () => {
    // What the app does: open the mic and listen to it in its own context.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const app = new AudioContext(); await app.resume();
    const heard = app.createAnalyser(); heard.fftSize = 8192;
    app.createMediaStreamSource(stream).connect(heard);
    // The player: its own context, sound to the speakers.
    const player = new AudioContext(); await player.resume();
    const tone = player.createOscillator(), level = player.createGain(); tone.frequency.value = 440; level.gain.value = .5;
    tone.connect(level); level.connect(player.destination);
    await new Promise(r => setTimeout(r, 600));
    const room = __realVoice.loop.rooms[0];
    const probe = room.ctx.createAnalyser(); probe.fftSize = 8192; room.input.connect(probe);
    const rms = a => { const x = new Float32Array(a.fftSize); a.getFloatTimeDomainData(x); return Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length); };
    const before = rms(heard);
    tone.start();
    await new Promise(r => setTimeout(r, 1500));
    const duringRms = rms(heard), roomRms = rms(probe);
    tone.stop();
    await new Promise(r => setTimeout(r, 800));
    const raw = __realVoice.wav('raw'), mic = __realVoice.wav('mic'), out = __realVoice.wav('out');
    const track = stream.getAudioTracks()[0];
    track.stop();
    await new Promise(r => setTimeout(r, 200));
    return { before, duringRms, roomRms, afterRms: rms(heard), roomState: room.ctx.state, appState: app.state, rooms: __realVoice.loop.rooms.length, played: __realVoice.loop.played.length, sources: room.sources.length, rawTaps: raw.tapCount, micTaps: mic.tapCount, outTaps: out.tapCount, outOnsets: out.onsetTimes.length,
      state: __realVoice.state(), onset: __realVoice.events.find(e => e.kind === 'onset')?.t ?? null };
  })()`);
  console.log(JSON.stringify(report, null, 1));
  // With a silent microphone file, the page must hear the tone through the
  // loopback, then nothing; stopping the app's track must close the room.
  const ok = report.before < .01 && report.duringRms > .1 && report.afterRms < .01 && report.roomState === 'closed' && report.rawTaps === 1 && report.outTaps >= 1 && report.state.tracks.every(t => t === 'ended');
  console.log(ok ? 'LOOPBACK OK' : 'LOOPBACK FAILED');
  code = ok ? 0 : 1;
  ws.close();
} finally {
  browser.kill('SIGTERM'); server.close();
  await sleep(500); fs.rmSync(profile, { recursive: true, force: true });
}
process.exit(code);
