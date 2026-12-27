// Pairing UI and optional review captures. The server's Rust checks cover encrypted redemption.
import fs from 'node:fs';
import path from 'node:path';
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const out = process.env.SHOT_DIR;
const before = process.env.PREFIX === 'before';
const sizes = out ? [
  ['fold', 750, 832, 2.625, true], ['cover', 344, 882, 2.625, true],
  ['phone', 412, 915, 2.625, true], ['tablet', 1316, 822, 2.25, true],
  ['win125', 1536, 816, 1.25, false], ['desktop', 1440, 900, 1, false],
] : [['desktop', 1440, 900, 1, false]];
const panel = '[aria-label="Connect voice to one chat"]';
const entry = '.dev-item:has([title^="Voice device"] )';

run(async () => {
  if (out) fs.mkdirSync(out, { recursive: true });
  for (const [name, w, h, dpr, mobile] of sizes) for (const theme of out ? ['dark', 'light'] : ['dark']) {
    await mock('/__mock/reset');
    const ws = await wsClient('Voice setup fixture');
    const shared = (await ws.rpc('create_session', { title: 'Garden chat' })).result;
    const p = await device();
    await p.viewport(w, h, mobile, dpr);
    await signIn(p, 'Voice setup review');
    await p.theme(theme);
    if (name === 'fold') {
      await p.eval(`__mod('lib/workspace.ts').then(m => m.splitPane('right'))`);
      await p.waitFor(`document.querySelectorAll('.pane').length === 2`);
    }
    await p.eval(`__mod('lib/store.ts').then(m => m.call({ method: 'create_session', params: { title: 'Private fixture', private: true } }))`);
    await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('devices'))`);
    await p.waitFor(`document.querySelector('.dev-list')`);
    const shot = async (what) => { if (out) await p.shot(path.join(out, `${before ? 'before' : 'after'}-${what}-${name}-${theme}.png`)); };
    await p.click('.dev-add-btn');
    await p.waitFor(`document.querySelector('.menu-item')`);
    await sleep(150);
    await shot('devices-menu');
    if (before) {
      check(await p.eval(`![...document.querySelectorAll('.menu-item')].some(e => /Add a voice device|Connect voice to one chat/.test(e.textContent))`), `${name}/${theme}: base has no voice choice`);
    } else {
      await p.clickText('.menu-item', 'Connect voice to one chat');
      await p.waitFor(`document.querySelector('${panel} select')`);
      check(await p.eval(`(() => {
        const section = document.querySelector('${panel}'), s = section.querySelector('select');
        return s.offsetHeight >= (matchMedia('(pointer: coarse)').matches ? 44 : 32) && s.getBoundingClientRect().right <= innerWidth + 1 &&
          [...s.options].some(o => o.textContent === 'Garden chat') &&
          ![...s.options].some(o => o.textContent === 'Private fixture') && section.querySelector('.btn-primary').disabled;
      })()`), `${name}/${theme}: only shared choices, no implicit target, and picker fits`);
      await p.eval(`(() => { const s = document.querySelector('${panel} select'); s.value = ${JSON.stringify(shared.id)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await shot('voice-picker');
      await p.click(`${panel} .btn-primary`);
      const at = `${panel} .code-big`;
      await p.waitFor(`document.querySelector('${at}')`);
      const code = await p.eval(`document.querySelector('${at}').textContent`);
      check(/^\d{4}-\d{4}$/.test(code) && await p.eval(`!!document.querySelector('${panel} .fp') && !document.querySelector('${panel} .pair-qr')`), `${name}/${theme}: shows a voice code and server key, not normal app pairing`);
      const joined = (await ws.rpc('mock_join_voice_device', { code })).result;
      const reused = await ws.rpc('mock_join_voice_device', { code });
      check(!!joined?.id && reused.error?.code === 'bad_request', `${name}/${theme}: code works once`);
      // Never put even a mock pairing credential in a review image.
      await p.eval(`document.querySelector('${at}').textContent = '0000-0000'`);
      await shot('voice-code');
      await p.click(`${panel} [aria-label=Close]`);
      await p.waitFor(`document.querySelector('${entry}')?.textContent.includes('Voice device · Garden chat')`);
      await p.click(`${entry} .dev-row`);
      check(await p.eval(`(() => { const s = document.querySelector('.settings-body'); return s.scrollWidth <= s.clientWidth + 1; })()`), `${name}/${theme}: bound device stays within Settings`);
      await shot('voice-bound');
      await p.click(`${entry} [aria-label="Remove Voice device"]`);
      await p.click('.dialog-actions button[type=submit]');
      await p.waitFor(`!document.querySelector('${entry}')`);
      check(!(await ws.rpc('list_devices')).result.some((d) => d.id === joined.id), `${name}/${theme}: remove revokes the entry`);
    }
    await p.close();
    ws.close();
  }
  finish();
});
