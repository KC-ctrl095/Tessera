// Streamed speech in a real browser: the server's pieces through the app's
// own request, player and sound graph. What is asserted comes from the sound
// card's own schedule (every buffer start and stop) and the player's record.
import { check, device, finish, mock, run, signIn } from './cdp.mjs';

// Every buffer the sound card was asked to play, and when it was cut short.
const card = `(() => {
  window.__sched = [];
  const start = AudioBufferSourceNode.prototype.start, stop = AudioBufferSourceNode.prototype.stop;
  AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0) { this.__entry = { when, offset, seconds: this.buffer.duration, stopAt: Infinity }; __sched.push(this.__entry); return start.call(this, when, offset); };
  AudioBufferSourceNode.prototype.stop = function (when = 0) { if (this.__entry) this.__entry.stopAt = Math.min(this.__entry.stopAt, when); return stop.call(this, when); };
})()`;

// One sentence through speakLine and the conversation's own playback.
const say = (mode, during = '') => `(async () => {
  const [speech, engines, store] = await Promise.all([__mod('lib/voice/speech.ts'), __mod('lib/voice/engines.ts'), __mod('lib/store.ts')]);
  await store.call({ method: 'mock_voice', params: { stream: true, speech: ${JSON.stringify(mode)}, bench: ${mode === 'break'} } });
  window.__speechPlayers = []; __sched.length = 0;
  const context = window.__context ??= new AudioContext(); await context.resume();
  const output = engines.playback('en-US', false, context), abort = new AbortController();
  const began = performance.now(), marks = {}, wait = ms => new Promise(r => setTimeout(r, ms));
  const line = await speech.speakLine('A sentence for the streamed voice to say.', 'server', undefined, abort.signal);
  marks.ready = performance.now() - began; marks.completeWhenReady = line.pieces.ended; marks.wholeWhenReady = !!line.whole;
  const done = output.play('A sentence for the streamed voice to say.', line, () => {
    // The first time the sound begins (it begins again after a hold or a wait).
    if (marks.started !== undefined) return;
    marks.started = performance.now() - began; marks.completeAtStart = line.pieces.ended; marks.piecesAtStart = line.pieces.list.length;
  });
  const player = () => window.__speechPlayers[0];
  ${during}
  let error; await done.catch(e => { error = String(e?.message ?? e); });
  marks.done = performance.now() - began;
  // What was really heard: each buffer from its start to its end or its stop.
  const heard = __sched.map(e => [e.when, Math.min(e.when + e.seconds - e.offset, e.stopAt)]).filter(r => r[1] > r[0] + .02).sort((a, b) => a[0] - b[0]);
  const gaps = heard.slice(1).map((r, i) => Math.round((r[0] - heard[i][1]) * 1000));
  const requests = (await store.call({ method: 'mock_voice', params: {} })).requests;
  const span = heard.length ? heard.at(-1)[1] - heard[0][0] : 0;
  return { marks, error, gaps, span, heard: heard.length, trace: player()?.trace, players: window.__speechPlayers.length, seconds: line.pieces.seconds, pieces: line.pieces.list.length,
    failed: line.pieces.failed?.name ?? line.pieces.failed?.message, sound: context.state, requests: requests.filter(r => r.method === 'speak' || r.method === 'cancel_voice') };
})()`;

const near = (value, want, slack) => Math.abs(value - want) <= slack;
const silences = gaps => gaps.filter(ms => ms > 5);

run(async () => {
  await mock('/__mock/reset');
  const p = await device(); await signIn(p, 'Streamed voice');
  await p.eval(card);
  const gap = await p.eval(`(async () => {
    const { Duck, Pauses } = await __mod('lib/voice/flow.ts');
    const duck = new Duck(), pauses = new Pauses();
    const start = performance.now();
    for (let t = start - 2000; t < start; t += 40) duck.tick(.03, .12, t);
    duck.tick(.4, .12, start); pauses.tick(.5, start);
    // Block the actual renderer, then deliver just one more loud frame.
    while (performance.now() - start < 700) {}
    const at = performance.now();
    return { soft: duck.tick(.4, .12, at), talk: duck.talking, held: pauses.tick(.5, at).interrupt };
  })()`);
  check(!gap.soft && !gap.talk && !gap.held, 'a starved page cannot join two brief sounds into sustained speech');

  // The voice keeps ahead of the listener.
  let r = await p.eval(say('stream', `await wait(600); marks.level = output.level(); marks.played = player().played();`));
  check(r.sound === 'running' && r.players === 1 && r.pieces === 6 && near(r.seconds, 2.4, .001), 'a streamed sentence arrives as six pieces on a running sound graph');
  check(r.marks.completeWhenReady === false && r.marks.completeAtStart === false && r.marks.piecesAtStart < 6, `the first sound does not wait for the sentence (${r.marks.piecesAtStart} of 6 pieces at the start)`);
  check(r.marks.started < 700 && near(r.marks.done - r.marks.started, 2400, 600), `it starts at once and lasts as long as the sentence (${Math.round(r.marks.started)} ms, ${Math.round(r.marks.done - r.marks.started)} ms)`);
  check(r.heard === 6 && silences(r.gaps).length === 0 && r.trace.waits.length === 0, `the six pieces play back to back: no silence between them (${r.gaps.join(', ')} ms)`);
  check(r.marks.level > 0 && r.marks.played > .3 && r.marks.played < .75, 'the level meter hears the sentence, and the player knows how much of it was played');
  check(!r.error && r.requests.filter(q => q.method === 'speak').at(-1)?.stream === 'stream', 'the app asked for a streamed reply');

  // No gap yet in the first second of tone. Resume where the fade began.
  r = await p.eval(say('stream', `await wait(700); marks.before = player().played(); output.duck(true); await wait(50); marks.held = player().played(); await wait(600); marks.after = player().played(); output.duck(false); await wait(150); marks.resumed = player().played();`));
  check(r.marks.held === r.marks.after && near(r.marks.held, r.marks.before, .08), `a hold stops the sound where it is (${r.marks.before.toFixed(3)} s, ${r.marks.after.toFixed(3)} s)`);
  check(r.trace.waits.length === 1 && r.trace.waits[0].held && near(r.trace.waits[0].at, r.marks.held, 1e-6) && r.trace.runs.length === 2 && near(r.trace.runs[1][1], r.marks.held, 1e-6) && near(r.trace.runs[1][2], 2.4 - r.marks.held, 1e-6), 'without a gap the rest of the tone plays from the hold');
  check(r.marks.resumed > r.marks.held && r.marks.resumed < r.marks.held + .3 && silences(r.gaps).length === 1 && silences(r.gaps)[0] >= 500, `the only silence is the hold itself (${silences(r.gaps).join(', ')} ms)`);
  check(near(r.marks.done - r.marks.started, 2400 + 650, 700) && !r.error, 'held time is not played time and the sentence still ends whole');

  // A take-over ends the stream, at the server too.
  // 200 ms into the sound: the voice is still making the sentence.
  r = await p.eval(say('stream', `await wait(200); abort.abort(); output.cancel();`));
  check(r.failed === 'AbortError' && r.pieces < 6 && !r.error, `a take-over ends the sentence after ${r.pieces} of 6 pieces`);
  check(r.requests.at(-1)?.method === 'cancel_voice' && r.marks.done < 900, 'the server is told to stop making the rest');
  check(r.heard >= 1 && r.span < .45, `nothing more is heard after the take-over (${r.span.toFixed(2)} s of sound in all)`);

  // The voice falls behind after a pause between phrases.
  r = await p.eval(say('slow'));
  check(r.trace.waits.length === 1 && r.trace.waits[0].pause && !r.trace.waits[0].held && near(r.trace.waits[0].at, 1.12, .001), `a slow voice: the phrase is finished and the wait is at the pause (${r.trace.waits[0]?.at} s)`);
  check(silences(r.gaps).length === 1 && silences(r.gaps)[0] > 1000 && r.trace.runs.length === 2 && near(r.trace.runs[0][2], 1.12, .001) && near(r.trace.runs[1][2], 1.28, .001), `one silence, at the pause, and none inside either phrase (${r.gaps.join(', ')} ms)`);
  check(!r.error && r.pieces === 6, 'the rest of the sentence follows whole');

  // The voice falls behind inside a phrase: one wait, never a stutter.
  r = await p.eval(say('dry'));
  check(r.trace.waits.length === 1 && !r.trace.waits[0].pause && near(r.trace.waits[0].at, 1, .001), 'out of sound inside a phrase: the player waits for the rest of the sentence');
  check(silences(r.gaps).length === 1 && r.trace.runs.length === 2 && near(r.trace.runs[1][2], 1.4, .001), `the pieces that dribble in do not restart it: one silence, then the rest back to back (${r.gaps.join(', ')} ms)`);

  // The stream breaks part-way: the sentence again, whole.
  r = await p.eval(say('break'));
  const asked = r.requests.filter(q => q.method === 'speak').slice(-2);
  check(!r.error && asked.length === 2 && asked[0].stream === 'break' && !asked[1].stream && asked[0].chars === asked[1].chars, 'a stream that breaks is asked for again, whole, and played');

  // The stream fails while held. The replacement is a real, audible file.
  r = await p.eval(say('break', `
    const native = HTMLMediaElement.prototype.play;
    let audio;
    HTMLMediaElement.prototype.play = function () { audio = this; marks.from = this.currentTime; return native.call(this); };
    try {
      await wait(110); output.duck(true); marks.at = player().played();
      await wait(550); marks.broken = !!line.pieces.failed;
      marks.leaked = !!audio || output.level() > 0;
      output.duck(false);
      await wait(300); marks.level = output.level();
    } finally { HTMLMediaElement.prototype.play = native; }
  `));
  check(r.marks.broken && r.marks.at > 0 && !r.marks.leaked, 'a broken stream stays silent through the hold, including its replacement', r.marks);
  check(!r.error && r.marks.level > 0 && near(r.marks.from, r.marks.at, .001), 'the replacement plays from the fade point on release', r.marks);

  // A server that does not stream: the whole sentence, played as before.
  r = await p.eval(say('whole'));
  check(r.marks.wholeWhenReady && r.players === 0 && r.heard === 0 && !r.error && r.pieces === 0, 'a server that does not stream is played as one file, as before');

  // A quiet stretch, even before lowering, cannot identify a word break.
  const file = await p.eval(`(async () => {
    const { wav } = await __mod('lib/voice.ts'), { playback } = await __mod('lib/voice/engines.ts');
    const output = playback('en-US', false, __context);
    const samples = Float32Array.from({ length: 32000 }, (_, i) => i >= 9600 && i < 12800 ? 0 : .12 * Math.sin(i * .1));
    const Native = window.Audio;
    let audio;
    window.Audio = function(url) { return audio = new Native(url); };
    try {
      output.soften(true);
      const done = output.play('Two words.', { audio: wav(samples, 16000), mime: 'audio/wav' });
      for (let i = 0; i < 160 && audio.currentTime < 1.1; i++) await new Promise(r => setTimeout(r, 25));
      const at = audio.currentTime;
      output.duck(true); await new Promise(r => setTimeout(r, 200)); output.duck(false);
      const from = audio.currentTime;
      await done;
      return { at, from };
    } finally { window.Audio = Native; output.dispose(); }
  })()`);
  check(file.at >= 1.1 && near(file.from, file.at, .025), `a lowered file returns at the fade, not at a guess about word boundaries (${file.at.toFixed(3)} to ${file.from.toFixed(3)} s)`);
  await p.close();
  finish();
});
