// An offer is for new conversations only. Exercise hello and live changes separately.
import { SHOTS, check, device, finish, mock, run, signIn, wsClient } from './cdp.mjs';

const fakeMic = `window.SpeechRecognition = class {
  static async available() { return 'available'; }
  start() { if (!this.processLocally) throw Error('Expected offline recognition'); }
  abort() {}
}`;
const send = `document.querySelector('.composer [aria-label="Send"]:disabled')`;
const call = `document.querySelector('.composer .voice-call')`;
const dictating = `document.querySelector('.composer:not(.conversation) .voice-status[data-phase="listening"]')`;
const talking = `document.querySelector('.composer.conversation .voice-status[data-phase="listening"]')`;

run(async () => {
  for (const [width, height, touch] of [[412, 915, true], [1440, 900, false], [344, 882, true]]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const peer = await wsClient('Voice offer');
    const offer = talk => peer.rpc('mock_voice', { talk });
    await offer('standard');
    const p = await device();
    await p.viewport(width, height, touch);
    await signIn(p, 'Voice offer');
    await p.eval(fakeMic);
    await p.waitFor(`document.querySelector('.mic-btn')`);
    check(await p.eval(`!${call} && !!${send}`), `${width} empty box has Send and no conversation button`);
    for (const theme of ['dark', 'light']) {
      await p.theme(theme);
      await p.shot(`${SHOTS}/dictate-${width}-${theme}.png`);
      await offer('offered');
      await p.waitFor(call);
      check(await p.eval(`!${send}`), `${width} ${theme} conversation replaces Send without reloading`);
      await p.shot(`${SHOTS}/talk-${width}-${theme}.png`);
      await offer('standard');
      await p.waitFor(`!${call} && ${send}`);
    }
    await p.click('.mic-btn');
    await p.waitFor(dictating);
    check(await p.eval(`!!${dictating}`), `${width} microphone starts dictation`);
    await p.click('.voice-status button');
    await p.waitFor(send);
    await p.eval(`Promise.all([__mod('lib/bus.ts'), __mod('lib/workspace.ts')]).then(([b, w]) => b.paneAction(w.workspace.focused(), 'voice'))`);
    await p.waitFor(dictating);
    check(await p.eval(`!!${dictating}`), `${width} voice action starts dictation`);
    await p.click('.voice-status button');
    await offer('offered');
    await p.waitFor(call);
    await p.click('.voice-call');
    await p.waitFor(talking);
    await offer('standard');
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.server.voice_talk === false)`);
    check(await p.eval(`!!${talking}`), `${width} removing the offer leaves the current conversation running`);
    await p.click('[aria-label="End voice conversation"]');
    await p.waitFor(send);
    check(await p.eval(`!${call}`), `${width} no new call after ending`);
    await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('voice'))`);
    const stands = (id) => `document.querySelector('#${id} .voice-state')?.textContent`;
    await p.waitFor(`${stands('voice-reply')} === 'Needs a voice' && ${stands('voice-recognition')}?.startsWith('Works · ')`);
    check(await p.eval(`document.querySelector('#voice-reply .btn').textContent === 'Choose a voice' && !document.querySelector('#voice-recognition .btn')`), `${width} Settings says that dictation works, and what talking still needs`);
    await p.shot(`${SHOTS}/standard-${width}.png`);
    await offer('preparing');
    await p.waitFor(`${stands('voice-reply')} === 'Getting a natural voice ready…'`);
    check(await p.eval(`!document.querySelector('#voice-reply .btn')`), `${width} while a voice is being made ready there is nothing to choose`);
    check(!p.errors.length, `${width} no page errors`, p.errors);
    await p.close();

    await offer(null);
    const old = await device();
    await old.viewport(width, height, touch);
    await signIn(old, 'Older server');
    await old.waitFor(call);
    check(await old.eval(`__mod('lib/store.ts').then(m => !('voice_talk' in m.state.server))`), `${width} an older server keeps the button without the new field`);
    check(!old.errors.length, `${width} no older server page errors`, old.errors);
    await old.close();
    peer.close();
  }
  finish();
});
