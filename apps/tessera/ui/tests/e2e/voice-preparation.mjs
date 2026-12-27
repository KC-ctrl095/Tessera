import { SHOTS, check, device, finish, mock, run, signIn } from './cdp.mjs';

const row = '#set-voice-preparation';
const words = {
  queued: 'Getting ready: 0 of 147 MB',
  getting_ready: 'Getting ready: 62 of 147 MB',
  low_disk: 'Waiting: not enough free space',
  offline: 'Waiting: no connection to the download source',
  metered: 'Waiting: metered connection',
  failed: "Couldn't get voice ready",
  unsupported: 'Unavailable on this server',
  ready: 'Ready',
  off: 'Off',
};
const rpc = (p, method, params) => p.eval(`__mod('lib/store.ts').then(m => m.call(${JSON.stringify({ method, params })}))`);
const show = (p, state) => p.waitFor(`document.querySelector('${row} .setting-help > span')?.textContent === ${JSON.stringify(words[state])}`);

run(async () => {
  for (const [width, height, mobile] of [[344, 882, true], [412, 915, true], [1440, 900, false]]) for (const theme of ['dark', 'light']) {
    await mock('/__mock/reset');
    const p = await device(); await p.viewport(width, height, mobile); await signIn(p, 'Voice preparation'); await p.theme(theme);
    await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('voice'))`);
    await p.waitFor(`document.querySelector('#set-voice .disclosure')`);
    await p.eval(`document.querySelector('#set-voice .disclosure').click()`);
    await p.waitFor(`document.querySelector('${row}')`);
    for (const state of Object.keys(words).filter(s => s !== 'off')) {
      await rpc(p, 'mock_voice', { preparation: state });
      await show(p, state);
      await p.eval(`document.querySelector('${row}').scrollIntoView({ block: 'center', behavior: 'instant' })`);
      const fit = await p.eval(`(() => {
        const e = document.querySelector('${row}'), bounds = e.getBoundingClientRect();
        // The words where they are drawn, and the switch with its larger hit area.
        const words = (x) => { const r = document.createRange(); r.selectNodeContents(x); return r.getBoundingClientRect(); };
        const parts = [...['.setting-title', '.setting-help', '.setting-disclose'].map(s => words(e.querySelector(s))), e.querySelector('.setting-switch').getBoundingClientRect()]
          .map(r => [r.left, r.right, r.width > 0]);
        return { parts, left: bounds.left, right: bounds.right, width: innerWidth, copies: document.querySelectorAll('${row}').length };
      })()`);
      check(fit.copies === 1 && fit.parts.every(([left, right, seen]) =>
        seen && left >= Math.max(-1, fit.left - 1) && right <= Math.min(fit.width + 1, fit.right + 1)), `${width}/${theme}: one row fits for ${state}`, fit);
      await p.shot(`${SHOTS}/voice-preparation-${state}-${width}-${theme}.png`);
    }
    await p.click(`${row} [role=switch]`); await show(p, 'off');
    const config = await rpc(p, 'get_voice');
    check(config.prepare_in_background === false && config.engine === 'auto', `${width}/${theme}: switch persists Off without changing voice route`);
    await p.shot(`${SHOTS}/voice-preparation-off-${width}-${theme}.png`);
    await p.click(`${row} .setting-disclose`);
    const details = await p.eval(`document.querySelector('${row} .setting-details-body').textContent`);
    check(['Whisper', 'Piper', 'Vosk', 'GitHub', 'Hugging Face', '147 MB', 'voice/', 'Check now'].every(s => details.includes(s)), `${width}/${theme}: Details explains what, where, how big and Check now`);
    await p.eval(`document.querySelector('${row}').scrollIntoView({ block: 'center', behavior: 'instant' })`);
    await p.shot(`${SHOTS}/voice-preparation-details-${width}-${theme}.png`);
    await p.clickText(`${row} .setting-details-body button`, 'Check now');
    await p.waitFor(`__mod('lib/store.ts').then(m => m.call({ method: 'mock_voice', params: {} })).then(r => r.requests.some(req => req.method === 'install_voice'))`);
    check((await rpc(p, 'get_voice')).prepare_in_background === false, `${width}/${theme}: Check now leaves the background switch Off`);
    const deviceOnly = await rpc(p, 'save_voice', { config: { ...config, engine: 'device', prepare_in_background: true } });
    await p.waitFor(`document.querySelector('${row} .setting-help > span')?.textContent === 'Not needed for this choice'`);
    check(deviceOnly.server.preparation === 'off' && await p.eval(`document.querySelector('${row} [role=switch]').disabled`), `${width}/${theme}: device speech needs no download`);
    const local = await rpc(p, 'save_voice', { config: { ...deviceOnly, engine: 'server' } });
    check(local.server.preparation === 'getting_ready', `${width}/${theme}: choosing server speech starts preparation`);
    check(p.errors.length === 0, `${width}/${theme}: no browser errors`, p.errors);
    await p.close();
  }
  finish();
});
