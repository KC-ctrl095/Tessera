// Picks the alternative only inside this browser. There is no app setting or test switch.
import fs from 'node:fs';
import path from 'node:path';
import { APP, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const out = process.env.SHOT_DIR;
const compact = process.env.PREFIX === 'before';
const profiles = [['cover', 344, 882, 2.625, true], ['fold', 750, 832, 2.625, true], ['phone', 412, 915, 2.625, true],
  ['tablet', 1316, 822, 2.25, true], ['win125', 1536, 816, 1.25, false], ['desktop', 1440, 900, 1, false]];
const root = compact ? '.voice-status' : '.voice-view';
const phase = name => `document.querySelector('${root}')?.dataset.phase === '${name}'`;
const words = compact ? '.voice-words' : '.voice-view-words';
const call = '.pane.focused [aria-label="Start voice conversation"]';
const end = `${root} [aria-label="End voice conversation"]`;
const control = index => `.voice-view-controls button:nth-child(${index})`;
const settings = params => `__mod('lib/store.ts').then(m => m.call({method:'mock_voice', params:${JSON.stringify(params)}}))`;
const input = `(() => {
  window.SpeechRecognition = class {};
  const Native = AudioContext;
  window.__v = { starts: 0, stops: 0, gain: 0, contexts: [] };
  navigator.mediaDevices.getUserMedia = async () => {
    if (__v.denied) throw new DOMException('Permission denied', 'NotAllowedError');
    if (__v.hold) await new Promise(r => { __v.allow = r; });
    const track = Object.assign(new EventTarget(), { stop() { if (!this.stopped) __v.stops++; this.stopped = true; } });
    __v.starts++; __v.track = track;
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };
  window.AudioContext = class extends Native {
    constructor() { super(); __v.contexts.push(this); }
    createMediaStreamSource() {
      const osc = this.createOscillator(), gain = this.createGain();
      gain.gain.value = __v.gain;
      __v.talk = value => { __v.gain = gain.gain.value = value; };
      osc.connect(gain); osc.start(); return gain;
    }
  };
})()`;

async function enableCandidate(p) {
  await p.send('Network.enable');
  await p.send('Network.setCacheDisabled', { cacheDisabled: true });
  const loaded = [];
  p.on('Network.requestWillBeSent', e => { if (e.request.url.includes('/VoiceView.tsx')) loaded.push(e.request.url); });
  p.on('Fetch.requestPaused', async ({ requestId, request }) => {
    const body = (await (await fetch(request.url)).text()).replace(/const fullVoiceView = (false|true);/, 'const fullVoiceView = true;');
    await p.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }], body: Buffer.from(body).toString('base64') });
  });
  await p.send('Fetch.enable', { patterns: [{ urlPattern: `${APP}src/lib/voice/host.ts*`, requestStage: 'Request' }] });
  return loaded;
}

async function film(p, state, step, set = () => 'void 0') {
  const box = await p.eval(`(() => { const {x,y,width,height} = document.querySelector('.voice-view-stage').getBoundingClientRect(); return {x,y,width,height}; })()`);
  for (let frame = 0; frame < 8; frame++) {
    await p.eval(set(frame * step));
    await p.shot(path.join(out, `frame-${state}-${frame}.png`), box);
  }
}

// (It turns a constant round in the source on its way to the browser. The built page has only what came of it.)
if (process.env.BUILT) console.log('ALL OK (skipped: needs the page from src/)');
else run(async () => {
  if (out) fs.mkdirSync(out, { recursive: true });
  for (const [name, width, height, dpr, mobile] of out ? profiles : profiles.slice(0, 1)) for (const theme of out ? ['dark', 'light'] : ['dark']) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device();
    const loaded = compact ? [] : await enableCandidate(p);
    await p.viewport(width, height, mobile, dpr);
    await signIn(p, 'Voice review'); await p.theme(theme);
    const shot = async state => { if (out) await p.shot(path.join(out, `${compact ? 'before' : 'after'}-${state}-${name}-${theme}.png`)); };
    const films = out && !compact && name === 'cover' && theme === 'dark';
    if (name === 'fold') {
      await p.eval(`__mod('lib/workspace.ts').then(m => m.splitPane('right'))`);
      await p.waitFor(`document.querySelectorAll('.pane').length === 2`);
    }
    await p.eval(settings({ stream: true, bench: true, stream_case: out ? 'words' : 'unicode' }));
    await p.eval(input);
    // Keep Thinking on screen for the review. The actual model and player still run once released.
    await p.eval(`__mod('lib/store.ts').then(m => { const send = m.api.send; m.api.send = (...args) => { window.releaseAnswer = () => send(...args); return Promise.resolve(null); }; })`);
    check(loaded.length === 0 && await p.eval('__v.starts === 0'), `${name}/${theme}: no voice surface or microphone before the tap`);
    await p.click(call);
    await p.waitFor(phase('listening'));
    check(await p.eval(`document.querySelector('${root}').hasAttribute('data-mic') && __v.starts === 1`), 'open microphone is shown only after capture starts');
    if (!compact) {
      check(loaded.length === 1 && await p.eval(`document.querySelector('.pane.focused .chat')?.inert && document.activeElement?.textContent.includes('Back to chat')`), 'view loads on the tap and takes focus without exposing the chat beneath');
      await p.key('Escape');
      await p.waitFor(`!document.querySelector('.voice-view') && !!document.querySelector('.voice-resume')`);
      check(await p.eval(`__v.stops === 0 && document.querySelector('.chat:not([inert])') && document.activeElement.classList.contains('voice-resume')`), 'Escape shows the same chat without dropping capture and returns focus');
      await p.click('.voice-resume'); await p.waitFor(phase('listening'));
    }
    await p.eval('__v.talk(.24)');
    const settled = out ? 'Please tell me ' : '🌙 Please tell me ';
    await p.waitFor(`document.querySelector('${root} .voice-settled')?.textContent === ${JSON.stringify(settled)} && document.querySelector('${root} .voice-forming')?.textContent.includes('short story')`);
    await shot('listening');
    check(await p.eval(`document.querySelector('${words}').scrollWidth <= document.querySelector('${words}').clientWidth`), 'settled words stay in place while the rest forms');
    if (!out && !compact) {
      await p.send('Performance.enable');
      const layout = async () => (await p.send('Performance.getMetrics')).metrics.find(m => m.name === 'LayoutCount').value;
      const initial = await layout();
      await p.eval('__v.talk(.09)');
      await p.waitFor(`+document.querySelector('.voice-reed').style.getPropertyValue('--voice-level') < .6`);
      await p.eval('__v.talk(.25)');
      await p.waitFor(`+document.querySelector('.voice-reed').style.getPropertyValue('--voice-level') > .9`);
      const layouts = (await layout()) - initial;
      console.log(`Audio-level update layout passes: ${layouts}`);
      check(layouts === 0, 'audio levels change the Reed without laying out the page');
      await p.send('Performance.disable');
    }
    if (films) {
      await p.eval(`window.__reed = document.querySelector('.voice-reed')`);
      // Freeze the CSS transition at evenly spaced positions between two sampled input levels.
      await p.eval(`__v.talk(.07)`);
      await p.waitFor(`+__reed.style.getPropertyValue('--voice-level') < .45`);
      await sleep(160);
      // Use sampled levels with a fixed screenshot clock, so a slow capture cannot miss the transition.
      await p.eval(`window.__quietLevel = +__reed.style.getPropertyValue('--voice-level'); __v.talk(.31)`);
      await p.waitFor(`+__reed.style.getPropertyValue('--voice-level') > .9`);
      await p.eval(`window.__inputPeak = +__reed.style.getPropertyValue('--voice-level'); __reed.style.setProperty('--voice-level', __quietLevel);`);
      await sleep(160);
      await p.eval(`__reed.style.setProperty('--voice-level', __inputPeak); getComputedStyle(__reed.children[1]).transform; window.__frames = __reed.getAnimations({subtree:true}); for (const a of __frames) { a.pause(); a.currentTime = 0; }`);
      await film(p, 'listening', 16, t => `__frames.forEach(a => a.currentTime = ${t})`);
      await p.eval(`__frames.forEach(a => a.finish())`);
    }
    await p.eval('__v.talk(0)');
    await p.waitFor(`${phase('waiting')} && typeof releaseAnswer === 'function'`);
    if (!compact) check(await p.eval(`!document.querySelector('${control(2)}').disabled`), 'Interrupt is available while the answer is being prepared');
    await shot('thinking');
    if (films) {
      await p.eval(`window.__frames = __reed.getAnimations({subtree:true}).filter(a => a.animationName); for (const a of __frames) a.pause();`);
      await film(p, 'thinking', 400, t => `__frames.forEach(a => a.currentTime = ${t})`);
      await p.eval(`__frames.forEach(a => a.play())`);
    }
    if (!compact) check(await p.eval(`!document.querySelector('.voice-view-caption').textContent && document.querySelector('.voice-view-words').textContent.includes('about the moon')`), 'final user words remain in place while the answer is not yet audible');
    await p.eval('void releaseAnswer()');
    await p.waitFor(phase('speaking'));
    if (!compact) await p.waitFor(`document.querySelector('.voice-view-caption').textContent.startsWith('The moon keeps') && +document.querySelector('.voice-reed').style.getPropertyValue('--voice-level') > .09`);
    await shot('speaking');
    check(await p.eval(`(() => { const el = document.querySelector('${root}'), r = el.getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth && [...el.querySelectorAll('button')].every(b => b.offsetWidth >= 44 && b.offsetHeight >= 44); })()`), `${name}/${theme}: fits without sideways scroll and every control is at least 44px`);
    if (!compact) {
      if (films) {
        // Sample the real output envelope on its media clock, not the screenshot clock.
        await p.eval(`window.__reedLevels = []; window.__reedTimer = setInterval(() => __reedLevels.push(__reed.style.getPropertyValue('--voice-level')), 80)`);
        await sleep(710);
        const levels = await p.eval(`clearInterval(__reedTimer); __reedLevels.slice(0,8)`);
        await p.eval(`window.__outputPeak = ${Math.max(...levels.map(Number))}`);
        check(new Set(levels).size > 2, 'output level follows the changing audio envelope');
        await p.eval(`__reed.querySelectorAll('i').forEach(i => i.style.transition = 'none')`);
        await film(p, 'speaking', 80, t => `__reed.style.setProperty('--level', ${levels[t / 80] ?? levels.at(-1) ?? 0})`);
        await p.eval(`__reed.style.removeProperty('--level'); __reed.querySelectorAll('i').forEach(i => i.style.removeProperty('transition'))`);
        await p.waitFor(phase('speaking'));
      }
      await p.click(control(1));
      await p.waitFor(`__v.stops === 1 && document.querySelector('.voice-view')?.hasAttribute('data-muted')`);
      check(await p.eval(`!document.querySelector('.voice-view').hasAttribute('data-mic') && __v.contexts[0].state === 'closed' && __v.contexts[1].state === 'running'`), 'mute closes the capture graph and leaves the playback graph running');
      if (!out) {
        await p.waitFor(`document.querySelector('.voice-view-caption').textContent.includes('far side') && +document.querySelector('.voice-reed').style.getPropertyValue('--voice-level') > 0`);
        check(await p.eval(`!document.querySelector('.voice-view-caption').textContent.includes('keeps the same face') && +document.querySelector('.voice-reed').style.getPropertyValue('--voice-level') > 0`), 'muted playback continues, with only its current spoken piece and real level');
      } else await p.waitFor(`document.querySelector('.voice-view-caption')?.textContent`);
      await p.click(control(2));
      await p.waitFor(phase('listening'));
      check(await p.eval(`!document.querySelector('.voice-view-caption').textContent && document.querySelector('.voice-view-state').textContent === 'Microphone muted'`), 'interrupt clears the caption without unmuting');
      await shot('muted');
      if (films) await film(p, 'muted', 160);
      if (!out) {
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        await p.click(control(1));
        await p.waitFor(`document.querySelector('.voice-view').hasAttribute('data-mic') && __v.starts === 2`);
        await p.eval('__v.talk(.16)');
        await p.waitFor(`(() => { const r = document.querySelector('.voice-reed'); return +r.style.getPropertyValue('--voice-stepped') > 0 && getComputedStyle(r.children[1]).transitionProperty === 'none'; })()`);
        check(await p.eval(`(() => { const r = document.querySelector('.voice-reed'); const step = Number(r.style.getPropertyValue('--voice-stepped')); return step * 5 === Math.round(step * 5) && !r.getAnimations({ subtree: true }).length; })()`), 'reduced motion shows real levels in still steps without interpolation');
        await p.click(control(1));
      } else {
        await p.click(control(1));
        await p.waitFor(`document.querySelector('.voice-view').hasAttribute('data-mic') && __v.starts === 2`);
      }
    }
    await p.eval(settings({ bench: false }));
    const peer = await wsClient('Voice review peer');
    const sid = await p.eval(`__mod('lib/workspace.ts').then(m => m.workspace.panes[m.workspace.focused()]?.content?.sessionId)`);
    await peer.rpc('update_session', { session_id: sid, permission: 'ask' });
    await peer.rpc('send', { session_id: sid, content: [{ type: 'text', text: 'Delete the build cache please.' }] });
    if (!compact) {
      await p.waitFor(phase('approval'));
      await shot('approval');
      if (films) await film(p, 'approval', 160);
      await p.click('.voice-view-head button');
    }
    await p.waitFor(`!!document.querySelector('.approval [data-answer="deny"]')`);
    if (compact) await shot('approval');
    check(await p.eval(`!document.querySelector('.chat[inert]') && !!document.querySelector('.approval [data-answer="deny"]')`), 'approval stays in chat with its normal actions');
    await p.click('.approval [data-answer="deny"]');
    if (!compact) await p.click('.voice-resume');
    if (!compact && !out) {
      await p.eval('__v.hold = true');
      await p.click(control(1));
      await p.waitFor(`typeof __v.allow === 'function'`);
      await p.click(end);
      await p.eval('__v.allow()');
      await p.waitFor(`__v.starts === __v.stops && __v.starts === 3 && __v.contexts.every(c => c.state === 'closed')`);
      check(true, 'End closes both graphs and releases even a later microphone grant');
      await p.waitFor(`!!document.querySelector('${call}')`);
      await p.eval('__v.hold = false; __v.denied = true');
      await p.click(call);
    } else await p.eval(`__v.track.dispatchEvent(new Event('ended'))`);
    await p.waitFor(compact ? `document.querySelector('.toast-error') && !document.querySelector('.voice-status')` : phase('error'));
    await shot('error');
    if (films) {
      await p.eval(`window.__reed = document.querySelector('.voice-reed')`);
      await film(p, 'error', 160);
      // Replay the three real silhouettes and measured peak levels on one fixed clock for comparison.
      await film(p, 'change', 160, t => `(() => {
        const room = document.querySelector('.voice-view');
        const phase = ${t} < 320 ? 'listening' : ${t} < 800 ? 'waiting' : 'speaking';
        room.dataset.phase = phase; room.dataset.mic = 'true';
        __reed.style.setProperty('--voice-level', phase === 'listening' ? __inputPeak : phase === 'speaking' ? __outputPeak : 0);
        for (const a of __reed.getAnimations({subtree:true})) { a.pause(); a.currentTime = a.animationName ? ${t} - 320 : 120; }
      })()`);
      await p.eval(`const room = document.querySelector('.voice-view'); room.dataset.phase = 'error'; delete room.dataset.mic;`);
    }
    check(await p.eval(`__v.starts === __v.stops && __v.contexts.every(c => c.state === 'closed') && !document.querySelector('${root}[data-mic]')`), 'error ends both graphs and never claims the microphone is on');
    if (!compact) await p.click(end);
    check(!p.errors.length, `${name}/${theme}: no uncaught browser errors`, p.errors);
    peer.close(); await p.close();
  }
  finish();
});
