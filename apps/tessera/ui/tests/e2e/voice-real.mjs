// The runner starts one server and browser per call so that cold really is cold.
// Use voice-real.sh, not the mock runner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomInt } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setModelScenario, model, replyWords } from './voice-real-model.mjs';
import { observe } from './voice-real-observe.mjs';
import { Page, sleep } from './cdp.mjs';

const { ROOT, E2E_OUT: out, VOICE_SERVER_PORT: port, VOICE_MODEL_PORT: modelPort, CDP_PORT, CHROMIUM, TESSERA_BIN, VOICE_UI_DIST, VOICE_ENGINES, VOICE_VOSK } = process.env;
if (!ROOT || !/^1844[1-8]$/.test(port) || modelPort !== '18449' || CDP_PORT !== '9611') throw Error('Use voice-real.sh');
const app = `http://127.0.0.1:${port}/web/`;
const debug = `http://127.0.0.1:${CDP_PORT}`;
const start = '[aria-label="Start voice conversation"]';
const end = '[aria-label="End voice conversation"]';
const children = new Set();
let stopping = false;
function child(bin, args, file, env = process.env) {
  const fd = fs.openSync(file, 'w');
  try {
    const cp = spawn(bin, args, { env, stdio: ['ignore', fd, fd] });
    cp.on('error', e => { cp.failure = e.code; });
    children.add(cp);
    return cp;
  } finally { fs.closeSync(fd); }
}
async function stop(cp) {
  if (!cp) return;
  const down = () => cp.exitCode !== null || cp.signalCode !== null || cp.failure;
  if (!down()) {
    cp.kill('SIGTERM');
    for (let i = 0; i < 40 && !down(); i++) await sleep(50);
    if (!down()) cp.kill('SIGKILL');
    for (let i = 0; i < 20 && !down(); i++) await sleep(50);
  }
  children.delete(cp);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  if (stopping) return;
  stopping = true;
  await Promise.all([...children].map(stop));
  process.exit(130);
});
const first = (e, kind, after = -Infinity) => e.find(x => x.kind === kind && x.t > after);
// Records what the app plays from the audio thread: every frame with its
// place on the sound card's clock (`currentFrame`), posted in 4096-frame
// blocks. A busy page delays the messages but loses nothing.
const tapModule = `class RigTap extends AudioWorkletProcessor {
  constructor() { super(); this.buffer = new Float32Array(4096); this.used = 0; this.from = 0; }
  process(inputs) {
    const input = inputs[0] && inputs[0][0], length = input ? input.length : 128;
    if (this.used === 0) this.from = currentFrame;
    if (input) this.buffer.set(input, this.used);
    this.used += length;
    if (this.used >= this.buffer.length) {
      this.port.postMessage({ frame: this.from, samples: this.buffer }, [this.buffer.buffer]);
      this.buffer = new Float32Array(4096); this.used = 0;
    }
    return true;
  }
}
registerProcessor('rig-tap', RigTap);
// Forward the initial question. Queue the second sound from the same
// browser microphone until the actual speaker has been playing a while.
// Only silence changes. Keep the lead-in and every frame after it.
class DuringPlayback extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super(); this.after = processorOptions.after;
    this.queue = new Float32Array(sampleRate * 20);
    this.written = 0; this.read = 0;
  }
  process([[mic], [speaker]], [[out]]) {
    if (!mic) return true;
    if (currentTime < 4) { out.set(mic); return true; }
    if (this.written + mic.length > this.queue.length) return true;
    this.queue.set(mic, this.written);
    if (this.written >= .12 * sampleRate && this.start == null && mic.some(x => Math.abs(x) > .015)) this.start = this.written;
    this.written += mic.length;
    if (!this.read && speaker?.some(x => Math.abs(x) > .05)) {
      this.playing ??= currentTime;
      if (this.start != null && currentTime - this.playing >= this.after) {
        this.read = this.start - Math.round(.12 * sampleRate);
        this.port.postMessage(currentTime + .12);
      }
    }
    if (this.read) {
      out.set(this.queue.subarray(this.read, this.read + out.length));
      this.read += out.length;
    }
    return true;
  }
}
registerProcessor('during-playback', DuringPlayback);
`;
// A second sound while the reply plays: someone talking over it, or not.
const bargeCases = ['overlap', 'cough', 'echo-cough', 'echo-noise', 'echo-interrupt', 'echo-murmur'];
// The reply's own sound reaches the microphone as from a loudspeaker.
const echoCase = s => s.startsWith('echo');
const echoGain = Number(process.env.VOICE_ECHO_GAIN ?? .6);
if (!(echoGain > 0 && echoGain <= 2)) throw Error('VOICE_ECHO_GAIN is a level between 0 and 2');
const fixture = fileURLToPath(new URL('./voice-real-fixtures.py', import.meta.url));
const inputs = path.join(out, 'inputs');
fs.mkdirSync(inputs);
execFileSync('python3', [fixture, 'make', inputs]);
const spans = JSON.parse(fs.readFileSync(path.join(inputs, 'spans.json')));
const cases = process.env.VOICE_SCENARIOS.split(',');
const repeats = Number(process.env.VOICE_REPEATS);
if (!cases.every(x => x in spans) || !Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw Error('Check VOICE_SCENARIOS and VOICE_REPEATS');

const verifiedVoice = path.join(ROOT, 'verified-voice');
function prepareEngines() {
  // Verify before extracting, using the Linux x64 pins in the product catalog.
  const assets = [
    [VOICE_ENGINES, 'whisper.tgz', 'whisper-b5454', 'a72becf15d7917f990f6313867a52638b82b7f9ef237fb0c980dac56a135781c'],
    [VOICE_ENGINES, 'piper.tgz', 'piper-2023.11.14-2', 'a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992'],
    [VOICE_VOSK, 'vosk-x64.zip', 'vosk-0.3.45', 'bbdc8ed85c43979f6443142889770ea95cbfbc56cffb5c5dcd73afa875c5fbb2'],
    [VOICE_VOSK, 'vosk-model.zip', 'vosk-models-0.15', '30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498'],
    [VOICE_ENGINES, 'ggml-tiny-q5_1.bin', 'models', '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7'],
    [VOICE_ENGINES, 'en_US-joe-medium.onnx', 'voices', '58afce0321b8d9c46d7cdf9c16500cc55a793b4220212dba6b70fb788b3baf06'],
    [VOICE_ENGINES, 'en_US-joe-medium.onnx.json', 'voices', '3d6d5410b3795cb1950595247ef8f06190719e6fdbfa3a2356d8ec368e1aad33'],
  ];
  if (process.env.VOICE_FINAL) {
    // Pinned contents of the two Linux x64 archives in voice/catalog.rs.
    const root = process.env.VOICE_FINAL;
    const lib = path.join(root, 'sherpa-onnx-v1.12.34-linux-x64-shared-no-tts-lib/lib');
    const model = path.join(root, 'sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8');
    const dir = 'parakeet-tdt-110m-en-int8/model';
    assets.push(
      [lib, 'libonnxruntime.so', 'sherpa-onnx-1.12.34', '7a6019216c8b6194101291ab8cd1ad9803f087306b10f6f0ef384c52fe879138'],
      [lib, 'libsherpa-onnx-c-api.so', 'sherpa-onnx-1.12.34', 'b45fc8fd29b520c4af0bc8f7dde17536d76d7691a9802956f2df25646ec722f1'],
      [model, 'decoder.int8.onnx', dir, 'f7c331c5504c2e593c76ed22b728e3f554af6c4a383dde862e719ced08b1da19'],
      [model, 'encoder.int8.onnx', dir, '0f35509ddeb9b39002fb077d979a9fe74f06eb0bc4dd5c34f512f82e5111d657'],
      [model, 'joiner.int8.onnx', dir, 'bf7dff69e9f2cdbe9943d70da358f38b361c115ba0105bae7e908e0d6ec782f6'],
      [model, 'tokens.txt', dir, '450e56bd2f036fe5b6aa821865838cc5aa9d8b0106134ce9a9ba0664abe6cd10'],
    );
  }
  for (const [root, file, dir, expected] of assets) {
    const input = path.join(root, file), dest = path.join(verifiedVoice, dir);
    if (createHash('sha256').update(fs.readFileSync(input)).digest('hex') !== expected) throw Error(`Wrong digest for ${file}`);
    fs.mkdirSync(dest, { recursive: true });
    if (file.endsWith('.tgz')) execFileSync('tar', ['xf', input, '-C', dest, '--strip-components=1']);
    else if (file.endsWith('.zip')) execFileSync('python3', ['-m', 'zipfile', '-e', input, dest]);
    else fs.copyFileSync(input, path.join(dest, file));
  }
  // As in listen_connection.rs, mark these pinned files as staged without
  // running the installer's self-check, which would open a worker before cold.
  fs.writeFileSync(path.join(verifiedVoice, 'vosk-models-0.15/checked-v2'), 'ok');
}
prepareEngines();

// The natural voice from local files (VOICE_NATURAL): the program is named in
// the settings with its fingerprint, as an owner would; the model and the
// voice are linked into the voice folder.
const natural = process.env.VOICE_NATURAL;
const naturalSha = natural ? createHash('sha256').update(fs.readFileSync(path.join(natural, 'pocket-tts'))).digest('hex') : '';
function setup(home, scenario) {
  fs.cpSync(verifiedVoice, path.join(home, 'voice'), { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  if (natural) {
    fs.mkdirSync(path.join(home, 'voice/pocket/voices'), { recursive: true });
    for (const file of ['model.safetensors', 'tokenizer.json', 'voices/alba.safetensors']) fs.symlinkSync(path.join(natural, file), path.join(home, 'voice/pocket', file));
    if (process.env.VOICE_NATURAL_FORCE) {
      // A verdict that lets it speak (as measured it would be Piper's turn on a slow computer).
      const threads = Math.max(1, Math.min(8, os.availableParallelism() - 2));
      fs.writeFileSync(path.join(home, 'voice/pocket/fitness.json'), JSON.stringify({ program: naturalSha, threads, pace: 0.7, first_ms: 400, at: Math.floor(Date.now() / 1000) }));
    }
  }
  fs.writeFileSync(path.join(home, 'config.toml'), `default_model = "fixture/m"
[server]
web_access = true
[voice]
engine = "server"
server_model = "tiny"
server_voice = "${natural ? '' : 'en_US-joe-medium'}"
language = "en"
keep_audio = false
${natural ? `[voice.natural_program]\npath = ${JSON.stringify(path.join(natural, 'pocket-tts'))}\nsha256 = "${naturalSha}"\n` : ''}[agent]
permission = "${scenario === 'approval' ? 'ask' : 'read_only'}"
review_interval = 0
[security]
default_permission = "${scenario === 'approval' ? 'ask' : 'read_only'}"
[tuning."*"]
small = "off"
check = false
[[provider]]
id = "fixture"
kind = "openai_chat"
base_url = "http://127.0.0.1:${modelPort}/v1"
discover = false
[[provider.models]]
id = "m"
context_window = 32768
`);
}

async function reachable(url, cp) {
  for (let i = 0; i < 150; i++) {
    if (cp.exitCode !== null || cp.signalCode !== null || cp.failure) throw Error(`Child exited before ${new URL(url).pathname} was ready`);
    try { if ((await fetch(url, { signal: AbortSignal.timeout(500) })).ok) return; } catch {}
    await sleep(100);
  }
  throw Error(`Not ready: ${new URL(url).pathname}`);
}

async function attach() {
  // Attach only to the browser just started with the file flag. The general
  // mock suite helper may start a different browser when a port disappears.
  const info = await (await fetch(`${debug}/json/version`)).json();
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map(), listeners = new Map();
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data), request = pending.get(msg.id);
    if (request) {
      pending.delete(msg.id);
      if (msg.error) request.reject(Error(msg.error.message));
      else request.resolve(msg.result);
    }
    if (msg.method) for (const f of listeners.get(`${msg.sessionId}|${msg.method}`) ?? []) f(msg.params);
  });
  ws.addEventListener('close', () => {
    for (const { reject } of pending.values()) reject(Error('Chromium connection closed'));
    pending.clear();
  });
  const conn = {
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) return reject(Error('Chromium connection is not open'));
        ws.send(JSON.stringify({ id: ++id, method, params, sessionId }));
        pending.set(id, { resolve, reject });
      });
    },
    on(sessionId, method, fn) {
      const key = `${sessionId}|${method}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
      return () => listeners.get(key).delete(fn);
    },
  };
  const { browserContextId } = await conn.send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
  const p = new Page(conn, sessionId, targetId);
  await p.init();
  return p;
}

async function pair(p, home) {
  const code = [randomInt(10000), randomInt(10000)].map(x => String(x).padStart(4, '0')).join('-');
  const db = new DatabaseSync(path.join(home, 'tessera.db'));
  try {
    db.prepare('INSERT INTO pairing_codes(code, expires_at) VALUES (?, ?)').run(code, Date.now() + 60_000);
    // The fixture already configured its model and route. Do not let the
    // separate first-run setup wizard cover the controls during the call.
    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('setup_completed', '1');
  }
  finally { db.close(); }
  await p.goto(app, 100);
  await p.waitFor(`document.querySelector('[aria-label="Pairing code"]')`, 25000);
  await p.click('[aria-label="Pairing code"]');
  await p.type(code);
  await p.waitFor(`document.querySelector('.workspace')`, 15000);
  await p.waitFor(`document.querySelector(${JSON.stringify(start)})?.checkVisibility({checkVisibilityCSS: true})`, 15000);
}

function childrenOf(pid) {
  const ids = new Set();
  try {
    for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
      try {
        for (const id of fs.readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim().split(/\s+/)) if (id) ids.add(Number(id));
      } catch { /* a thread exited */ }
    }
  } catch { /* the server exited */ }
  return [...ids];
}

async function frame(p, dir, name) {
  const r = await p.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(dir, 'frames', `${name}.png`), Buffer.from(r.data, 'base64'));
}

async function runCase(scenario, repeat) {
  const name = `${scenario}-${repeat}`;
  const dir = path.join(out, name), privateDir = path.join(ROOT, name);
  fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  fs.mkdirSync(privateDir);
  const home = path.join(privateDir, 'home');
  setup(home, scenario);
  setModelScenario(scenario);
  let server, chrome, p;
  const result = { scenario, repeat, outputs: {}, samples: [], frameTimes: [] };
  let shots = Promise.resolve(), capturing = false, watchWorkers;
  result.listenWorkers = [];
  try {
    server = child(TESSERA_BIN, ['serve', '--no-scheduler', '--bind', `127.0.0.1:${port}`, '--web', VOICE_UI_DIST], path.join(privateDir, 'server.log'), { ...process.env, TESSERA_HOME: home });
    await reachable(`${app}api/health`, server);
    chrome = child(CHROMIUM, ['--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-features=AudioServiceOutOfProcess', '--disable-dev-shm-usage',
      `--remote-debugging-port=${CDP_PORT}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${path.join(privateDir, 'chrome')}`,
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${path.join(inputs, `${scenario}.wav`)}`,
      '--window-size=1280,820', 'about:blank'], path.join(privateDir, 'chrome.log'));
    await reachable(`${debug}/json/version`, chrome);
    p = await attach();
    await p.viewport(1120, 760);
    // Exercise different words of the reply, not one fixed echo every time.
    const after = 1.6 + ((repeat - 1) % 5) * .8;
    const loop = echoCase(scenario) ? { gain: echoGain, delayMs: 40, timed: bargeCases.includes(scenario), after } : {};
    // The audio-thread recorder (see voice-real-observe.mjs), at the app's own address.
    p.on('Fetch.requestPaused', ({ requestId }) => void p.send('Fetch.fulfillRequest', { requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }, { name: 'Cache-Control', value: 'no-store' }],
      body: Buffer.from(tapModule).toString('base64') }).catch(() => {}));
    await p.send('Fetch.enable', { patterns: [{ urlPattern: '*/__rig-tap.js', requestStage: 'Request' }] });
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${observe.toString()})(${JSON.stringify(scenario)}, ${JSON.stringify(loop)})` });
    await pair(p, home);
    if (scenario === 'clear') watchWorkers = setInterval(() => {
      for (const pid of childrenOf(server.pid)) {
        if (result.listenWorkers.includes(pid)) continue;
        try {
          if (fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[1] === '--tessera-listen-worker') result.listenWorkers.push(pid);
        } catch { /* the worker exited between reads */ }
      }
    }, 250);
    await p.click(start);
    await p.waitFor(`__realVoice.events.some(e => e.kind === 'mic-open')`, 12000);
    const [firstSpan, lastSpan] = [spans[scenario][0], spans[scenario].at(-1)];
    const waitAfter = { ordinary: 11000, clear: 7700, hesitation: 7900, list: 7900, overlap: 6200, cough: 12000, long: 22000, approval: 4400, disconnect: 6200, tile: 6300,
      echo: 20000, 'echo-cough': 14000, 'echo-noise': 12000, 'echo-interrupt': 10000, 'echo-murmur': 16500 }[scenario];
    const firstOnset = `__realVoice.events.find(e => e.kind === 'onset')?.t`;
    // Begin collecting before the fixture starts and merge all real frames later.
    capturing = true;
    shots = (async () => {
      const base = await p.eval('performance.now()');
      for (let i = 0; capturing; i++) {
        const t = await p.eval('performance.now()');
        await sleep(Math.max(0, base + 200 * i - t));
        if (!capturing) break;
        const frameTime = await p.eval('performance.now()');
        const tag = `frame-${String(i).padStart(3, '0')}-${Math.round(frameTime)}ms`;
        await frame(p, dir, tag);
        result.frameTimes.push({ tag, pageMs: frameTime });
        // Never burst captures to catch up if the machine missed a frame.
        i = Math.max(i, Math.floor((frameTime - base) / 200));
      }
    })().catch(e => { result.frameError = e.message; });
    await p.waitFor(firstOnset, 5000);
    const onset = await p.eval(firstOnset);
    const second = `__realVoice.events.find(e => e.kind === 'second-sound')?.t`;
    if (loop.timed) await p.waitFor(second, 25000);
    const target = loop.timed ? await p.eval(second) + lastSpan[1] - lastSpan[0] + waitAfter
      : onset + lastSpan[1] - firstSpan[0] + waitAfter;
    if (scenario === 'tile') {
      await p.waitFor(`__realVoice.events.some(e => e.kind === 'send')`, 9000);
      await p.eval(`__realVoice.mark('new-tile', __realVoice.state())`);
      await p.key('Enter', 'Enter', 1, 13);
      const count = await p.eval(`document.querySelectorAll('.pane').length`);
      if (count < 2 && await p.box('[aria-label="New tile"]')) await p.click('[aria-label="New tile"]');
      await p.waitFor(`document.querySelectorAll('.pane').length === 2`, 5000);
      const other = `.pane.focused ${start}`;
      await p.waitFor(`document.querySelector(${JSON.stringify(other)})`);
      await p.eval(`__realVoice.mark('start-second-tile', __realVoice.state())`);
      await p.click(other);
      await p.waitFor(`__realVoice.state().tracks.length === 2`, 9000);
      await p.eval(`__realVoice.mark('second-mic', __realVoice.state())`);
    }
    await sleep(Math.max(0, target - await p.eval('performance.now()')));
    if (scenario === 'echo-interrupt') {
      // A cold voice may only just have started the new answer. Keep the
      // audio thread recording through the end of its single sentence.
      await p.waitFor(`__realVoice.events.some(e => e.kind === 'audio-ended' && e.t > __realVoice.events.filter(x => x.kind === 'send')[1]?.t)`, 15000);
      await sleep(500);
    }
    result.beforeEnd = await p.eval('__realVoice.state()');
    if (scenario === 'approval' && await p.box('.approval [data-answer="deny"]')) {
      await p.eval(`__realVoice.mark('deny-click')`);
      await p.click('.approval [data-answer="deny"]');
      await sleep(500);
    }
    const close = `.pane.focused ${end}`;
    await p.eval(`__realVoice.mark('end-click')`);
    if (await p.box(close)) await p.click(close);
    else if (await p.box(end)) await p.click(end);
    await sleep(400);
    result.afterEnd = await p.eval('__realVoice.state()');
  } catch (e) {
    result.error = e.message;
  } finally {
    clearInterval(watchWorkers);
    capturing = false;
    await shots;
    // Never save onboarding screens or app storage. Only the allowlisted voice
    // events and the two synthetic PCM taps are exported from a paired page.
    if (p && await p.eval(`!!window.__realVoice && __realVoice.events.some(e => e.kind === 'mic-open')`).catch(() => false)) {
      try {
        result.events = await p.eval('__realVoice.events');
        result.afterEnd ??= await p.eval('__realVoice.state()');
        for (const [kind, file] of [['out', 'played.wav'], ['mic', 'heard.wav'], ['out-script', 'played-script.wav'], ['mic-script', 'heard-script.wav'], ...(echoCase(scenario) ? [['raw', 'stimulus.wav']] : [])]) {
          const { data, ...info } = await p.eval(`__realVoice.wav(${JSON.stringify(kind)})`);
          fs.writeFileSync(path.join(dir, file), Buffer.from(data, 'base64'));
          result.outputs[kind] = info;
        }
        if (echoCase(scenario) && bargeCases.includes(scenario)) {
          const tracks = [];
          for (const name of ['room-mic', 'room-speaker', 'room-reference']) {
            const { data, ...info } = await p.eval(`__realVoice.wav('${name}')`);
            result.outputs[name] = info;
            const wav = Buffer.from(data, 'base64');
            fs.writeFileSync(path.join(dir, name + '.wav'), wav);
            // A recorder can start before its inputs are connected at
            // graph startup. Reject any missing frames after that.
            if (info.tapCount !== 1 || info.recorder !== 'audio thread' || info.gaps.some(g => g.t > 500)) throw Error(`Incomplete ${name}`);
            tracks.push(new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) / 2));
          }
          result.room = roomTiming(...tracks);
        }
        result.players = await p.eval('__realVoice.speechTraces()');
      } catch (e) { result.captureError = e.message; }
    }
    await p?.close().catch(() => {});
    await Promise.all([stop(chrome), stop(server)]);
    if (result.error) {
      // Child logs contain only throwaway startup errors, and never leave the
      // private directory. Emit narrow diagnoses, not arbitrary startup logs.
      for (const part of ['chrome', 'server']) {
        const file = path.join(privateDir, `${part}.log`);
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
        result[`${part}Diagnostic`] = lines.filter(l => /sandbox|Failed to move|RTNETLINK|whisper|Piper|No such|permission denied|Error:/.test(l)).slice(-8);
      }
    }
    fs.rmSync(privateDir, { recursive: true, force: true });
  }
  if (result.events) {
    const events = result.events ?? [];
    result.route = first(events, 'route');
    if (result.route && (result.route.engine !== 'server' || !result.route.stream || !result.route.listen || !result.route.speak || result.route.keep_audio)) {
      result.error ??= 'Expected ready private server voice with live words and no retained audio';
    }
    const onset = first(events, 'onset')?.t;
    const e = events;
    if (onset != null) {
      const groups = ['clear', 'approval', 'tile', ...bargeCases].includes(scenario) ? spans[scenario].map(s => [s[0], s[1]]) : [[spans[scenario][0][0], spans[scenario].at(-1)[1]]];
      // With a loopback the microphone also carries the reply: find the
      // second stimulus in the clean feed.
      const stimulus = result.outputs[echoCase(scenario) ? 'raw' : 'mic'];
      const timed = first(e, 'second-sound')?.t;
      const startOf = i => i === 1 && timed != null ? timed : onset + groups[i][0] - groups[0][0];
      for (const [i, [lo, hi]] of groups.entries()) {
        const planned = startOf(i);
        const barge = i === 1 && bargeCases.includes(scenario);
        // The fake audio device can fall behind the page clock. For the
        // isolated second burst, use the captured mic's first audible block,
        // not just the timestamp extrapolated from the fixture's silence.
        const observedOnset = barge && timed != null ? timed : stimulus?.onsetTimes.find(t => barge ? t >= planned - 400 && t < planned + 3300 : Math.abs(t - planned) < 170);
        const a = barge && observedOnset != null ? observedOnset : planned;
        const b = a + hi - lo;
        const limit = groups[i+1] ? startOf(i+1) : Infinity;
        const range = e.filter(x => x.t >= a && x.t < limit);
        const updates = range.filter(x => x.kind === 'ui' && x.forming).filter((x,i,all) => x.words !== all[i-1]?.words);
        const send = first(range, 'send');
        const answer = send && first(range, 'answer-delta', send.t);
        const visibleAnswer = answer && first(range, 'answer-on-screen', answer.t);
        const play = send && first(range, 'audio-playing', send.t);
        const pcm = play && result.outputs.out?.onsetTimes.find(t => t >= play.t - 150 && t < play.t + 750);
        const delay = (t, t0) => t == null ? null : Math.round(t - t0);
        const previousAudio = e.filter(x => x.kind === 'audio-playing' && x.t < a).at(-1);
        const priorStopped = previousAudio && e.some(x => ['audio-stop', 'audio-ended'].includes(x.kind) && x.n === previousAudio.n && x.t < a);
        // The first stop after this sound began: of the piece that was playing then, or of the
        // next one (a piece can end and the following begin before the reply stops).
        const stopCurrent = previousAudio && range.find(x => x.kind === 'audio-stop');
        const resumed = stopCurrent && e.find(x => x.kind === 'audio-playing' && x.n === stopCurrent.n && x.t > stopCurrent.t);
        const quiet = stopCurrent && result.outputs.out?.quietSpans?.find(s => Math.abs(s.from - stopCurrent.t) <= 180);
        result.samples.push({ onset: a, end: b, observedOnset, firstWords: delay(updates[0]?.t, a), liveChanges: updates.length,
          liveChangesDuringSpeech: updates.filter(x => x.t <= b).length, updatesPerSecond: Math.round(updates.filter(x => x.t <= b).length * 10000 / (b-a)) / 10,
          send: delay(send?.t, b), sent: send?.text, answer: delay(answer?.t, b), visibleAnswer: delay(visibleAnswer?.t, b), playing: delay(play?.t, b), sound: delay(pcm, b),
          final: range.filter(x => x.kind === 'final-words').map(x => ({ method: x.method, text: x.text })),
          duringPlayback: barge ? observedOnset != null && !!previousAudio && !priorStopped : undefined,
          cut: barge && observedOnset != null ? delay(stopCurrent?.t, a) : null,
          pcmCut: barge && observedOnset != null && quiet ? delay(quiet.from, a) : null,
          resumeAfterStimulus: barge && resumed ? delay(resumed.t, b) : null });
      }
    }
  }
  if (echoCase(scenario) || scenario === 'long' || scenario === 'ordinary') result.verdict = judge(result);
  const line = `${JSON.stringify(result)}\n`;
  fs.writeFileSync(path.join(dir, 'timing.json'), line);
  fs.appendFileSync(path.join(out, 'timings.jsonl'), line);
  console.log(name, result.error ?? JSON.stringify(result.samples), JSON.stringify(result.afterEnd?.tracks));
  return result;
}

// All three tracks are audio-thread recordings of one room, 16 samples/ms.
// Find the second sound after the question. Compare actual and
// unattenuated playback over 5 ms, not across naturally loud/quiet words.
// Include every audible sample through the first two seconds of the phrase,
// well before the next answer (or a resumption) could be expected.
function roomTiming(mic, speaker, reference) {
  const audible = x => Math.abs(x) > .015 * 32767;
  const onset = mic.findIndex((x, i) => i > 4000 * 16 && audible(x));
  if (onset < 0) throw Error('No second voice in the room');
  let down = null, last = null, before = false;
  for (let i = onset - 16000; i < onset + 32000; i += 80) {
    let out = 0, full = 0;
    for (let j = i; j < i + 80; j++) {
      if (audible(speaker[j])) last = j;
      out += speaker[j] ** 2;
      full += reference[j] ** 2;
    }
    if (full < 80 * 200 ** 2) continue;
    if (i < onset && out > .9 * full) before = true;
    if (i >= onset && out <= 10 ** -1.2 * full) down ??= (i + 80 - onset) / 16;
  }
  const silent = last === null || last >= onset + 32000 - 80 ? null : (last + 1 - onset) / 16;
  // If the reply stopped before the gain reached -12 dB, the last audible
  // sample bounds both. Report that bound explicitly, not as a measured dip.
  return { onset: onset / 16, down, silent, before };
}

/** What a loudspeaker call must show, counted from the player's own events
 * and from the recorded playback. `long` is the same reply without the
 * loopback: its gaps are the baseline for the echo cases' gaps. */
function judge(result) {
  const scenario = result.scenario, endAt = first(result.events ?? [], 'end-click')?.t ?? Infinity;
  const e = (result.events ?? []).filter(x => x.t < endAt);
  const sends = e.filter(x => x.kind === 'send');
  // `audio-stop` is a pause() of a player that was still playing: a hold.
  const holds = e.filter(x => x.kind === 'audio-stop');
  const resumes = holds.filter(h => e.some(x => x.kind === 'audio-playing' && x.n === h.n && x.t > h.t));
  const starts = e.filter(x => x.kind === 'audio-playing');
  const players = [...new Set(starts.map(x => x.n))];
  const ended = new Set(e.filter(x => x.kind === 'audio-ended').map(x => x.n));
  const from = starts[0]?.t, to = e.filter(x => x.kind === 'audio-ended').at(-1)?.t ?? endAt;
  // Silences inside the reply, from the recorded playback itself.
  const quiet = (result.outputs.out?.quietSpans ?? []).filter(q => from != null && q.to != null && q.from >= from && q.to <= to + 50);
  const v = {
    sends: sends.length, sent: sends.map(x => x.text), holds: holds.length, resumes: resumes.length,
    aborts: e.filter(x => x.kind === 'abort' || x.kind === 'abort_turn').length,
    players: players.length, playersEnded: players.filter(n => ended.has(n)).length,
    silencesOver700ms: quiet.filter(q => q.ms >= 700).map(q => q.ms), longestSilence: Math.max(0, ...quiet.map(q => q.ms)),
  };
  // Holds that began on sound alone (the app's own note), among all holds.
  v.pauses = e.filter(x => x.kind === 'pause').length;
  // Every wait of a streamed sentence, from its player's own record: at a
  // pause between phrases (allowed when its audio was late), or inside a
  // phrase (a hole in the middle of words). Holds are counted above.
  const waits = (result.players ?? []).flatMap(p => p.waits.filter(w => !w.held));
  v.waitsAtPauses = waits.filter(w => w.pause).map(w => w.ms);
  v.waitsInPhrase = waits.filter(w => !w.pause).map(w => w.ms);
  // Frames the audio-thread recorder did not deliver (0: the recording is whole).
  v.lostFrames = result.outputs.out?.missingFrames ?? null;
  const stimulus = result.samples[1];
  if (stimulus && bargeCases.includes(scenario)) {
    // When the reply was first lowered at or after the second sound began (0: it already was).
    const ducks = e.filter(x => x.kind === 'duck');
    const already = ducks.filter(x => x.t < stimulus.onset).at(-1)?.on;
    const lowered = already ? stimulus.onset : ducks.find(x => x.on && x.t >= stimulus.onset)?.t;
    v.lowered = lowered == null ? null : Math.round(lowered - stimulus.onset);
  }
  if (scenario === 'ordinary') {
    const words = sends[0]?.text?.toLowerCase().match(/[a-z']+/g)?.join(' ');
    v.pass = v.sends === 1 && v.holds === 0 && words === 'actually stop and tell me about saturn instead'
      && from != null && from > sends[0].t;
  } else if (scenario === 'echo-interrupt') {
    v.duringPlayback = !!stimulus?.duringPlayback;
    v.cut = stimulus?.cut ?? null; v.pcmCut = stimulus?.pcmCut ?? null;
    v.room = result.room;
    // Words of the reply in what was sent as the person's message (none belong there).
    const own = new Set(replyWords);
    v.replyWordsSent = (sends[1]?.text ?? '').toLowerCase().match(/[a-z']+/g)?.filter(w => own.has(w)).length ?? 0;
    const words = sends[1]?.text?.toLowerCase().match(/[a-z']+/g)?.join(' ');
    v.delivered = v.sends === 2 && e.some(x => x.kind === 'final-words' && x.t >= stimulus?.onset && x.refined && x.text === sends[1].text)
      && words === 'actually stop and tell me about saturn instead';
    const saturn = e.find(x => x.kind === 'speak' && x.t > sends[1]?.t && /Saturn/.test(x.text));
    const next = starts.find(x => x.t > saturn?.t);
    v.answered = !!next && ended.has(next.n);
    const lowered = v.room?.down ?? v.room?.silent;
    v.pass = v.answered && v.duringPlayback && v.room?.before && lowered != null && lowered <= 400
      && v.room.silent != null && v.room.silent <= 1000 && v.delivered && v.resumes === 0 && v.replyWordsSent === 0;
  } else if (scenario === 'echo-murmur') {
    v.duringPlayback = !!stimulus?.duringPlayback;
    v.cut = stimulus?.cut ?? null; v.back = stimulus?.resumeAfterStimulus ?? null;
    // A voice without words: the reply stops once, calmly, and goes on from
    // its spot to its end when no words come of it. Never a second stop,
    // never a restart (every piece ends), never a message.
    v.pass = v.duringPlayback && v.sends === 1 && v.holds === 1 && v.pauses === 1 && v.resumes === 1 && v.aborts === 0
      && v.players > 0 && v.playersEnded === v.players;
  } else if (echoCase(scenario) || scenario === 'long') {
    if (bargeCases.includes(scenario)) v.duringPlayback = !!stimulus?.duringPlayback;
    // One question sent, the reply never held, paused or cut, every piece played to its end.
    v.pass = v.sends === 1 && v.holds === 0 && v.pauses === 0 && v.aborts === 0 && v.players > 0 && v.playersEnded === v.players
      && v.waitsInPhrase.length === 0 && (v.duringPlayback ?? true);
  }
  return v;
}

await new Promise((resolve, reject) => model.once('error', reject).listen(Number(modelPort), '127.0.0.1', resolve));
const verdicts = [];
let incomplete = false;
try {
  for (const scenario of cases) for (let repeat = 1; repeat <= repeats; repeat++) {
    const run = await runCase(scenario, repeat);
    if (run.error || run.captureError || run.frameError || !run.samples.length) incomplete = true;
    if (run.verdict) {
      verdicts.push({ run: `${scenario}-${repeat}`, ...run.verdict });
      if (!run.verdict.pass) incomplete = true;
    }
    if (bargeCases.includes(scenario) && (!run.samples[1]?.duringPlayback || (echoCase(scenario) && !run.room?.before))) {
      console.error(`${scenario}-${repeat}: the captured stimulus did not arrive during playback`);
      incomplete = true;
    }
    if (scenario === 'approval' && !run.events?.some(e => e.kind === 'ui' && e.approval)) {
      console.error(`approval-${repeat}: no approval card observed`);
      incomplete = true;
    }
  }
} finally {
  if (verdicts.length) {
    fs.writeFileSync(path.join(out, 'verdicts.json'), `${JSON.stringify(verdicts, null, 1)}\n`);
    for (const v of verdicts) console.log(`${v.pass === undefined ? 'BASE' : v.pass ? 'PASS' : 'FAIL'} ${v.run}: holds ${v.holds} (${v.pauses} on sound alone), resumed ${v.resumes}, sends ${v.sends}, aborts ${v.aborts}, pieces ended ${v.playersEnded}/${v.players}, silences>=700ms [${v.silencesOver700ms}], waits in a phrase [${v.waitsInPhrase}] at pauses [${v.waitsAtPauses}], lost frames ${v.lostFrames}${v.lowered !== undefined ? `, lowered ${v.lowered} ms` : ''}${v.cut !== undefined ? `, cut ${v.cut ?? v.pcmCut} ms, reply words sent ${v.replyWordsSent}` : ''}`);
  }
  model.closeAllConnections();
  await new Promise(resolve => model.close(resolve));
  await Promise.all([...children].map(stop));
}
if (incomplete) process.exitCode = 1;
