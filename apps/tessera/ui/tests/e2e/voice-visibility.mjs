import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

run(async () => {
  for (const layout of ['one tile', 'maximized neighbour', 'Fold pages', 'phone']) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device();
    const fold = layout === 'Fold pages', phone = layout === 'phone';
    if (fold || phone) await p.viewport(fold ? 750 : 344, 832, true, 2.625);
    await signIn(p, 'Voice visibility');
    const ws = action => p.eval(`__mod('lib/workspace.ts').then(m => { ${action} })`);
    const [first, second, third] = await ws(`
      const first = m.workspace.focused();
      const second = m.splitPane('right'); const third = ${fold ? "m.splitPane('right')" : 'null'};
      if (${layout === 'one tile'}) m.setLayoutKind('monocle');
      m.focusPane(first);
      return [first, second, third];
    `);
    if (!(first && second && (!fold || third))) throw Error(`Could not arrange ${layout} for voice`);
    const pane = id => `[data-pane-id="${id}"]`;
    await p.eval(`(() => {
      window.SpeechRecognition = class {};
      window.__voiceTracks = { starts: 0, stops: 0 };
      const Native = AudioContext;
      navigator.mediaDevices.getUserMedia = async () => {
        __voiceTracks.starts++;
        const track = Object.assign(new EventTarget(), { stop() { if (!this.stopped) __voiceTracks.stops++; this.stopped = true; } });
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      };
      window.AudioContext = class extends Native {
        createMediaStreamSource() {
          const osc = this.createOscillator(), gain = this.createGain();
          gain.gain.value = 0; osc.connect(gain); osc.start(); return gain;
        }
      };
    })()`);
    await p.eval(`__mod('lib/store.ts').then(m => m.call({method:'mock_voice', params:{stream:true}}))`);
    const call = `${pane(first)} [aria-label="Start voice conversation"]`;
    await p.waitFor(`!!document.querySelector('${call}')`);
    await p.eval(`document.querySelector('${call}').click()`);
    await p.waitFor(`document.querySelector('${pane(first)} .voice-status')?.dataset.phase === 'listening'`);
    if (fold) {
      await ws(`m.focusPane('${second}')`);
      check(await p.eval(`__voiceTracks.stops === 0 && !!document.querySelector('${pane(first)} .voice-status')`), 'on Fold, focusing a still-visible neighbour keeps the call');
    }
    await ws(layout === 'maximized neighbour' ? `m.toggleMaximize('${second}')` : `m.focusPane('${fold ? third : second}')`);
    await sleep(360);
    check(await p.eval(`__voiceTracks.starts === 1 && __voiceTracks.stops === 1 && !document.querySelector('${pane(first)} .voice-status')`), `${layout}: leaving the tile ends the call and stops the microphone`);
    await ws(`${layout === 'maximized neighbour' ? `m.toggleMaximize('${second}');` : ''} m.focusPane('${first}');`);
    check(await p.eval(`__voiceTracks.starts === 1 && !document.querySelector('${pane(first)} .voice-status')`), `${layout}: returning to the tile does not reopen the microphone`);
    await p.close();
  }
  finish();
});
