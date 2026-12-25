// Installed with CDP before the app loads. Observers forward the native calls
// unchanged. No test sound is injected into the app's audio graph, except
// with `loop.gain`: then everything the app plays reaches its microphone too,
// as from a loudspeaker in the same room, after the browser's own echo
// cancellation (so the worst case: a device whose canceller misses it).
export function observe(scenario, loop = {}) {
  const events = [], tracks = [], players = [], taps = [];
  const now = () => performance.now();
  const mark = (kind, fields = {}) => events.push({ t: now(), kind, ...fields });
  const nativeMic = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  const nativeStop = MediaStreamTrack.prototype.stop;
  // Loopback rooms (one per opened microphone) and every sound the app plays.
  const rooms = [], played = [], given = new Map();
  // Held on the room: a source node nothing refers to can be collected and fall silent.
  const measure = loop.timed;
  const feed = (room, stream) => {
    const node = nativeSource.call(room.ctx, stream);
    room.sources.push(node);
    if (!measure) return connect.call(node, room.input);
    // The left channel alone is played into the room. The right carries
    // the identical signal before lowering, never fed to the microphone.
    const split = room.ctx.createChannelSplitter(2);
    connect.call(node, split);
    connect.call(split, room.speaker, 0);
    connect.call(split, room.reference, 1);
  };
  async function loopback(stream) {
    const ctx = new AudioContext();
    void ctx.resume().catch(() => {});
    const out = ctx.createMediaStreamDestination(), source = nativeSource.call(ctx, stream);
    if (measure && !await loaded.get(ctx)) throw Error('Could not load the room recorder');
    const mic = measure ? new AudioWorkletNode(ctx, 'during-playback', { numberOfInputs: 2, outputChannelCount: [1], processorOptions: { after: loop.after } }) : source;
    if (measure) {
      connect.call(source, mic);
      mic.port.onmessage = ({ data }) => mark('second-sound', { t: now() + (data - ctx.currentTime) * 1000 });
    }
    connect.call(mic, out);
    // The clean stimulus, for onsets that echo would otherwise hide.
    connect.call(mic, tap(ctx, 'raw'));
    // A small speaker a little away: delayed, no deep bass, softer highs.
    const input = ctx.createDelay(1), low = ctx.createBiquadFilter(), high = ctx.createBiquadFilter(), gain = ctx.createGain();
    input.delayTime.value = (loop.delayMs ?? 40) / 1000;
    low.type = 'highpass'; low.frequency.value = 220; high.type = 'lowpass'; high.frequency.value = 6500;
    gain.gain.value = loop.gain;
    connect.call(input, low); connect.call(low, high); connect.call(high, gain); connect.call(gain, out);
    const room = { ctx, input, mic, sources: [] };
    if (measure) {
      room.speaker = ctx.createGain(); room.reference = ctx.createGain();
      connect.call(room.speaker, input);
      connect.call(room.speaker, mic, 0, 1);
      for (const name of ['mic', 'speaker', 'reference']) into(workletTap(ctx, 'room-' + name), room[name]);
    }
    rooms.push(room);
    for (const s of played) feed(room, s);
    const track = out.stream.getAudioTracks()[0];
    given.set(track, () => { for (const t of stream.getTracks()) nativeStop.call(t); void ctx.close().catch(() => {}); });
    return out.stream;
  }
  navigator.mediaDevices.getUserMedia = async (options) => {
    let stream = await nativeMic(options);
    if (loop.gain) stream = await loopback(stream);
    for (const track of stream.getAudioTracks()) {
      tracks.push(track);
      mark('mic-open', { n: tracks.length });
      track.addEventListener('ended', () => mark('mic-ended'));
    }
    return stream;
  };
  MediaStreamTrack.prototype.stop = function () {
    if (tracks.includes(this)) mark('mic-stop', { n: tracks.indexOf(this) + 1 });
    given.get(this)?.();
    given.delete(this);
    return nativeStop.call(this);
  };
  const sockets = [];
  const NativeSocket = WebSocket;
  window.WebSocket = class extends NativeSocket {
    constructor(url, ...args) {
      super(url, ...args);
      if (new URL(url).pathname !== '/web/api/secure') return;
      sockets.push(this);
      this.addEventListener('open', () => mark('socket-open'));
      this.addEventListener('close', ({code}) => mark('socket-close', {code}));
    }
  };
  const pending = new Map();
  const want = new Set(['listen_start', 'listen_audio', 'listen_end', 'transcribe', 'speak', 'send', 'stop', 'abort', 'abort_turn', 'cancel_voice', 'get_voice']);
  const parse = JSON.parse;
  const encode = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = function (value) {
    if (typeof value === 'string' && /^\{"id":\d+,"method":/.test(value)) {
      const method = /^\{"id":\d+,"method":"([a-z_]+)"/.exec(value)?.[1];
      if (want.has(method)) {
        const { id, params = {} } = parse(value);
        pending.set(id, method);
        if (method !== 'listen_audio' || params.seq === 0) {
          const detail = method === 'send' ? { text: params.content.find(p => p.type === 'text')?.text } : method === 'speak' ? { text: params.text } : {};
          mark(method, detail);
        }
      }
    }
    return encode.call(this, value);
  };
  let streamCount = 0;
  JSON.parse = function (data, ...args) {
    const result = parse.call(this, data, ...args);
    if (typeof data !== 'string' || !data.startsWith('{') || !result || typeof result !== 'object') return result;
    const e = result.event;
    if (e?.type === 'listen_words') mark('server-words', { text: e.text, stable: e.stable, endpoint: e.endpoint === true });
    if (e?.type === 'stream_delta' && e.delta?.part === 'text') mark('answer-delta', { text: e.delta.text });
    if (e?.type === 'stream_started') streamCount++;
    if (e?.type === 'stream_started' || e?.type === 'stream_ended') mark(e.type);
    const method = pending.get(result.id);
    if (method && ('result' in result || 'error' in result)) {
      pending.delete(result.id);
      if (result.error) mark('rpc-error', { method, code: result.error.code });
      else if (method === 'listen_end' || method === 'transcribe') mark('final-words', { method, text: result.result?.text, refined: result.result?.refined, live: result.result?.live, engine: result.result?.engine });
      else if (method === 'get_voice') {
        const { engine, server, keep_audio } = result.result;
        mark('route', { engine, keep_audio, stream: server?.stream, listen: server?.listen, speak: server?.speak });
      }
    }
    return result;
  };
  const NativeAudio = Audio;
  window.Audio = class extends NativeAudio {
    constructor(...args) {
      super(...args);
      const n = players.push(this);
      for (const event of ['playing', 'pause', 'ended', 'waiting', 'error']) {
        this.addEventListener(event, () => mark(`audio-${event}`, { n, at: this.currentTime, duration: this.duration }));
      }
    }
    pause() {
      if (!this.paused && !this.ended) mark('audio-stop', { n: players.indexOf(this) + 1, at: this.currentTime, duration: this.duration });
      return super.pause();
    }
  };
  // A sentence played in pieces has no audio element: its player reports the
  // same three moments (numbered apart from the elements).
  const streamed = [];
  window.__speechMark = (kind, player, at, duration) => {
    let n = streamed.indexOf(player);
    if (n < 0) n = streamed.push(player) - 1;
    mark(`audio-${kind}`, { n: 1000 + n, at, duration });
  };
  // The moments the reply is lowered and brought back, and the levels behind them.
  window.__voiceNote = (kind, detail) => mark(kind, detail);
  // Each streamed sentence's player keeps its own record of every stretch of
  // sound and every wait (`Player.trace`): the app's word on where it went quiet.
  window.__speechPlayers = [];
  const connect = AudioNode.prototype.connect;
  const nativeSource = AudioContext.prototype.createMediaStreamSource;
  // The recordings come from the audio thread (an AudioWorklet that posts
  // every frame with its position on the sound card's clock). The older
  // script taps run on the page's main thread: while the page is busy they
  // lose whole blocks and place later ones wrongly, which sounded like a
  // clipped first word or a hole inside a word that the app never played.
  // They are kept (`-script` recordings) to compare. The module is served
  // by the rig at the app's own address, so the app's rules stay as they are.
  const NativeContext = window.AudioContext, loaded = new WeakMap(), worklets = [];
  if (NativeContext) window.AudioContext = class extends NativeContext {
    constructor(...args) {
      super(...args);
      loaded.set(this, this.audioWorklet.addModule(new URL('__rig-tap.js', location.href).href)
        .then(() => true, e => { mark('tap-error', { message: String(e?.message ?? e) }); return false; }));
    }
  };
  function workletTap(context, kind) {
    const ready = loaded.get(context);
    if (!ready) return undefined;
    const tap = { kind, context, rate: context.sampleRate, blocks: [], offsets: [], node: undefined };
    worklets.push(tap);
    tap.ready = ready.then(ok => {
      if (!ok) return undefined;
      const node = new AudioWorkletNode(context, 'rig-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
      const zero = context.createGain();
      zero.gain.value = 0;
      connect.call(node, zero);
      connect.call(zero, context.destination);
      node.port.onmessage = ({ data }) => {
        tap.blocks.push(data);
        // Both clocks read together while the context runs (the app closes it when the call ends).
        if (context.state === 'running') tap.offsets.push(now() - context.currentTime * 1000);
      };
      return (tap.node = node);
    });
    return tap;
  }
  const into = (tap, source) => void tap?.ready.then(node => { if (node) connect.call(source, node); });
  // Page time of a moment on a recorder's clock: the median of the readings
  // of both clocks taken together while its context ran.
  function clockOffset(tap) {
    const offsets = tap.offsets.length ? [...tap.offsets] : [now() - tap.context.currentTime * 1000];
    offsets.sort((a, b) => a - b);
    return offsets[Math.floor(offsets.length / 2)];
  }
  // How much sound a recorder carried: the reply's own context is the loud one.
  const energy = tap => tap.blocks.reduce((sum, b) => { for (const s of b.samples) sum += s * s; return sum; }, 0);
  let onset;
  function tap(context, kind) {
    const node = context.createScriptProcessor(2048, 1, 1);
    const zero = context.createGain();
    zero.gain.value = 0;
    connect.call(node, zero);
    connect.call(zero, context.destination);
    const blocks = [];
    taps.push({ kind, blocks, rate: context.sampleRate });
    node.onaudioprocess = (e) => {
      const samples = e.inputBuffer.getChannelData(0).slice();
      const t = now() + 1000 * (e.playbackTime - context.currentTime - samples.length * (kind === 'out' ? 1 : 2) / context.sampleRate);
      blocks.push({ t, pos: e.playbackTime, samples });
      if (kind === (loop.gain ? 'raw' : 'mic') && onset == null) {
        const first = samples.findIndex(x => Math.abs(x) > .025);
        if (first >= 0) {
          onset = t + first / context.sampleRate * 1000;
          events.push({ kind: 'onset', t: onset });
          if (scenario === 'disconnect') setTimeout(() => {
            mark('drop'); sockets.at(-1)?.close(4000, 'Fixture disconnect');
          }, Math.max(0, onset + 1100 - now()));
        }
      }
    };
    return node;
  }
  const outputs = new WeakMap(), outputTaps = new WeakMap(), before = new WeakMap();
  AudioNode.prototype.connect = function (destination, ...args) {
    const connected = connect.call(this, destination, ...args);
    if (measure) before.set(destination, this);
    if (destination === this.context.destination && !destination.__vrBranch) {
      const ctx = this.context;
      if (!outputs.has(ctx)) {
        destination.__vrBranch = true;
        try { outputs.set(ctx, tap(ctx, 'out')); outputTaps.set(ctx, workletTap(ctx, 'out')); }
        finally { delete destination.__vrBranch; }
      }
      if (outputs.has(ctx)) connect.call(this, outputs.get(ctx));
      into(outputTaps.get(ctx), this);
      if (loop.gain && !rooms.some(r => r.ctx === ctx)) {
        if (!ctx.__vrSpeaker) {
          ctx.__vrSpeaker = ctx.createMediaStreamDestination();
          played.push(ctx.__vrSpeaker.stream);
          for (const room of rooms) feed(room, ctx.__vrSpeaker.stream);
        }
        if (!measure) connect.call(this, ctx.__vrSpeaker);
        else {
          if (!ctx.__vrPair) {
            ctx.__vrPair = ctx.createChannelMerger(2);
            connect.call(ctx.__vrPair, ctx.__vrSpeaker);
          }
          const level = this instanceof AnalyserNode && before.get(this);
          const full = level instanceof GainNode && before.get(level);
          connect.call(this, ctx.__vrPair, 0, 0);
          connect.call(full || this, ctx.__vrPair, 0, 1);
        }
      }
    }
    return connected;
  };
  AudioContext.prototype.createMediaStreamSource = function (...args) {
    const node = nativeSource.apply(this, args);
    connect.call(node, tap(this, 'mic'));
    into(workletTap(this, 'mic'), node);
    return node;
  };
  function ui() {
    const voice = [...document.querySelectorAll('.voice-view, .voice-status')].find(x => x.getClientRects().length);
    const inside = sel => voice?.querySelector(sel)?.textContent.trim() ?? '';
    return {
      phase: voice?.dataset.phase ?? '', mic: voice?.hasAttribute('data-mic') ?? false,
      label: inside('.voice-view-state, .voice-label'), words: inside('.voice-view-words, .voice-words'),
      forming: inside('.voice-forming'), settled: inside('.voice-settled'), caption: inside('.voice-view-caption'),
      approval: !!document.querySelector('.approval-actions'), tiles: document.querySelectorAll('.pane').length,
    };
  }
  let prev = '', priorAnswer = '', answerWire = 0, answerObserved = 0;
  const redraw = () => {
    const tail = [...document.querySelectorAll('.pane.focused .msg-assistant')].filter(x => x.checkVisibility({ checkVisibilityCSS: true })).at(-1)?.textContent.trim() ?? '';
    if (streamCount !== answerWire) { answerWire = streamCount; answerObserved = 0; }
    if (tail && tail !== priorAnswer && answerWire && !answerObserved) {
      answerObserved = answerWire;
      mark('answer-on-screen', { text: tail });
    }
    priorAnswer = tail;
    const state = ui(), key = JSON.stringify(state);
    if (key !== prev) { prev = key; mark('ui', state); }
    requestAnimationFrame(redraw);
  };
  requestAnimationFrame(redraw);
  // `out` and `mic` from the audio thread where it recorded (each frame at its
  // place on the sound card's clock); `out-script`, `mic-script` and `raw`
  // from the main-thread taps as before.
  function wav(kind) {
    // Room tracks start at frame zero in the same AudioContext. No
    // conversion to page time or independent clock offsets between them.
    const room = kind.startsWith('room-');
    const rate = 16000, start = room ? 0 : (onset ?? now()) - 500;
    const pcm = new Float32Array(Math.max(0, Math.ceil((now() - start) * rate / 1000)));
    const name = kind.replace(/-script$/, ''), own = worklets.filter(w => w.kind === name && w.blocks.length);
    const fromWorklet = kind === name && own.length > 0;
    // Every recorder as its blocks: `t` the page time of the first sample
    // (where it goes in the file), `pos` its place on the recorder's clock.
    let missing = 0;
    const gaps = [];
    const sources = fromWorklet ? own.map((w, n) => {
      const offset = room ? 0 : clockOffset(w);
      for (let i = 1; i < w.blocks.length; i++) {
        const lost = w.blocks[i].frame - w.blocks[i - 1].frame - w.blocks[i - 1].samples.length;
        if (lost > 0) { missing += lost; if (gaps.length < 40) gaps.push({ tap: n, t: Math.round(offset + w.blocks[i].frame / w.rate * 1000), frames: lost }); }
      }
      return { rate: w.rate, blocks: w.blocks.map(b => ({ t: offset + b.frame / w.rate * 1000, at: offset + b.frame / w.rate * 1000, pos: b.frame / w.rate, samples: b.samples })) };
    }) : taps.filter(x => x.kind === name && x.blocks.length).map(tap => {
      const anchor = tap.blocks[0];
      return { rate: tap.rate, blocks: tap.blocks.map(b => ({ t: b.t, at: anchor.t + (b.pos - anchor.pos) * 1000, pos: b.pos, samples: b.samples })) };
    });
    for (const source of sources) {
      for (const block of source.blocks) {
        const offset = Math.round((block.at - start) * rate / 1000);
        for (let i = 0; i < Math.floor(block.samples.length * rate / source.rate); i++) {
          const s = block.samples[Math.floor(i * source.rate / rate)];
          if (offset + i >= 0 && offset + i < pcm.length) pcm[offset + i] += s;
        }
      }
    }
    const onsetTimes = [], quietSpans = [];
    for (const source of sources) {
      let prevNonzero = -Infinity, prevTime;
      for (const block of source.blocks) {
        for (let i = 0; i < block.samples.length; i++) {
          if (Math.abs(block.samples[i]) <= .015) continue;
          const pos = block.pos + i / source.rate;
          const time = block.t + i / source.rate * 1000;
          if (pos - prevNonzero > .12) {
            onsetTimes.push(time);
            if (name === 'out' && prevTime != null) quietSpans.push({ from: prevTime, to: time, ms: Math.round((pos - prevNonzero) * 1000) });
          }
          prevNonzero = pos; prevTime = time;
        }
      }
      const end = source.blocks.at(-1);
      if (name === 'out' && prevTime != null && end.pos + end.samples.length / source.rate - prevNonzero >= .12) quietSpans.push({ from: prevTime });
    }
    onsetTimes.sort((a, b) => a - b);
    let last = -rate;
    for (let i = 0; i < pcm.length; i++) if (Math.abs(pcm[i]) > .015) last = i;
    const bytes = new Uint8Array(44 + pcm.length * 2), view = new DataView(bytes.buffer);
    for (const [offset, tag] of [[0,'RIFF'], [8,'WAVEfmt '], [36,'data']]) bytes.set(new TextEncoder().encode(tag), offset);
    for (const [offset, value] of [[4,bytes.length-8], [16,16], [24,rate], [28,rate*2], [40,bytes.length-44]]) view.setUint32(offset, value, true);
    for (const [offset, value] of [[20,1],[22,1],[32,2],[34,16]]) view.setUint16(offset,value,true);
    for (let i = 0; i < pcm.length; i++) view.setInt16(44+i*2, Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767), true);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i+8192));
    return { data: btoa(binary), start, onsetTimes, quietSpans, last: last < 0 ? null : start + last / rate * 1000, tapCount: sources.length,
      recorder: fromWorklet ? 'audio thread' : 'main thread', ...(fromWorklet ? { missingFrames: missing, gaps, rates: own.map(w => w.rate) } : {}) };
  }
  // Each streamed sentence's own record, numbered as its audio marks are, with
  // its clock's times as page times.
  function speechTraces() {
    // The players keep time on the clock of the context that played the reply.
    const reply = worklets.filter(w => w.kind === 'out').sort((a, b) => energy(b) - energy(a))[0], offset = reply ? clockOffset(reply) : undefined;
    return (window.__speechPlayers ?? []).map(player => ({
      n: 1000 + streamed.indexOf(player),
      runs: player.trace.runs.map(([clock, from, seconds]) => ({ t: offset === undefined ? null : offset + clock * 1000, from, seconds })),
      waits: player.trace.waits,
    }));
  }
  window.__realVoice = { events, mark, ui, wav, speechTraces, loop: { rooms, played }, state: () => ({ tracks: tracks.map(t => t.readyState), sockets: sockets.map(s => s.readyState), audio: players.map(a => ({ paused:a.paused, ended:a.ended })) }) };
}
