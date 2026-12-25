// The first start: pairing, setup and the way back to it, Help, remote access. Mock server and isolated Chromium profiles only.
import { APP, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const matrix = [[344, 882, true], [412, 915, true], [840, 884, true], [1440, 900, false]];
const q = s => `document.querySelector(${JSON.stringify(s)})`;
const open = (p, tab) => p.eval(`__mod('lib/ui.ts').then(m => m.openSettings(${JSON.stringify(tab)}))`);
const click = (p, s) => p.eval(`${q(s)}.click()`);
const enter = (p, s, value) => p.eval(`(() => { const i = ${q(s)}; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);

run(async () => {
  for (const [w, h, mobile] of matrix) for (const theme of ['dark', 'light']) {
    const tag = `${w}-${theme}`;
    await mock('/__mock/reset?fresh=1&unconfigured=1');
    const ws = await wsClient('Review fixture');
    await ws.rpc('set_remote_access', { urls: [], headers: {} });
    const p = await device();
    await p.viewport(w, h, mobile);
    await p.goto(APP);
    await p.theme(theme);
    const shot = async (s, name) => {
      await p.waitFor(q(s), 10000);
      await p.eval(`${q(s)}.scrollIntoView({block:'start'})`);
      await sleep(260);
      check(await p.eval(`document.documentElement.scrollWidth <= innerWidth + 1 && ![...document.querySelectorAll('.onb-card, .setup-card, .settings-body')].some(e => e.scrollWidth > e.clientWidth + 1)`), `${tag} ${name} fits`);
      if (w !== 840) await p.shot(`${SHOTS}/after-${name}-${tag}.png`);
    };
    await shot('.onb-body', 'pair');
    check(await p.eval(`${q('.pair-help')}.textContent.includes('Settings → Devices → Add…')`), `${tag}: pairing directions match the Devices menu`);
    await enter(p, '.code-input', '00000000');
    await shot('#onb-says span', 'pair-error');
    check(await p.eval(`document.querySelector('#onb-says').textContent.includes('get a new one') && document.querySelector('.pair-help').textContent.includes('10 minutes')`), `${tag}: bad code offers recovery and the code field gives the expiry`);
    await signIn(p, 'Review browser');
    await p.waitFor(q('.setup-wizard'), 10000);
    await p.theme(theme);
    await p.waitFor(`document.querySelectorAll('.ai-way').length === 4`);
    await shot('.setup-wizard', 'setup');
    if (w === 412) {
      const targets = await p.eval(`Array.from(document.querySelectorAll('.setup-wizard .ai-way .btn, .setup-later'), b => {
        const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        return { what: b.textContent.trim(), hit: [-21.5, 21.5].every(d => b.contains(document.elementFromPoint(x, y + d))), bottom: y + 22 };
      })`);
      check(targets.length === 5 && targets.every(t => t.hit && t.bottom < h), `${tag}: every way to an AI has a 44px target, all in sight without scrolling`, targets);
    }
    if (w === 840) {
      await p.viewport(750, 832, true);
      await sleep(300);
      const bottom = await p.eval(`${q('.setup-wizard .onb-card')}.getBoundingClientRect().bottom`);
      check(bottom <= 832, `Fold open ${theme}: the whole card fits`, bottom);
      await p.shot(`${SHOTS}/after-setup-fold-${theme}.png`);
      await p.viewport(w, h, mobile);
    }
    await click(p, '.setup-later');
    await p.waitFor(`!${q('.setup-wizard')}`);
    check(!(await ws.rpc('setup_status')).result.completed, `${tag}: pausing does not complete setup on the server`);
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__sawSetup = false; new MutationObserver(() => { if (${q('.setup-wizard')}) window.__sawSetup = true; }).observe(document, { childList: true, subtree: true });` });
    await p.goto(APP);
    await p.waitFor(q('.workspace'));
    await sleep(900);
    check(await p.eval(`!window.__sawSetup && !${q('.setup-wizard')}`), `${tag}: reopening the app does not show setup again`);
    check(await p.eval(`${q('.hero-next button')}?.textContent.trim() === 'Connect an AI'`), `${tag}: the empty chat has the way back to it`);
    await open(p, 'appearance');
    await p.waitFor(q('#help-suggestions'));
    check(await p.eval(`[...document.querySelectorAll('.settings-body .setting-scope')].filter(e => e.compareDocumentPosition(${q('#help-suggestions')}) & 4).at(-1)?.textContent === 'This device'`), `${tag}: device scope belongs to Suggestions`);
    await open(p, 'help');
    await shot('.settings-body', 'help');
    check(await p.eval(`!${q('#help-updates')} && !${q('.start-legal')}.open`), `${tag}: Updates stands only in the list of Settings, and legal is folded`);
    await click(p, '.start-legal summary');
    await shot('.help-legal', 'legal');
    const links = await p.eval(`Array.from(document.querySelectorAll('.help-guides'), list => Array.from(list.querySelectorAll('.link-btn'), b => b.getBoundingClientRect().toJSON()))`);
    check(links[0].length === 7 && links[1].length === 3 && links.every(rows => rows.every((r,i) =>
      (mobile ? r.height >= 44 : r.height <= 32) && (!i || r.top - rows[i-1].top <= (mobile ? 45 : 33)))), `${tag}: compact guide and legal rows with full touch targets`);
    await p.clickText('#setup-resume button', 'Connect');
    await p.waitFor(q('.setup-wizard'));
    check(await p.eval(`${q('#setup-title')}.textContent.trim() === 'Connect an AI'`), `${tag}: Help leads there while there is none`);
    await click(p, '.setup-later');
    await p.waitFor(`!${q('.setup-wizard')}`);
    await open(p, 'connection');
    await shot('.settings-body', 'connection');
    await shot('.remote-panel .remote-status', 'remote-off');
    check(await p.eval(`${q('.remote-status .strong')}.textContent === 'Off · no address shared' && !${q('.remote-panel .choice-card')}`), `${tag}: off is explicit and provider setup starts folded`);
    await click(p, '.remote-panel .advanced-block > .disclosure');
    await p.clickText('.remote-panel .choice-card', 'Set it up with Cloudflare');
    await enter(p, '.remote-panel input[type=password]', 'bad-token');
    await click(p, '.remote-panel button[type=submit]');
    await shot('.remote-panel .form-error', 'provider-error');
    check(await p.eval(`${q('.remote-panel .form-error')}.textContent.includes('token') && !!${q('.remote-panel input[type=password]')}`), `${tag}: provider refusal stays in the form so you can retry`);
    await ws.rpc('mock_tunnel', { hostname: 'tessera.example.com', connected: true });
    await ws.rpc('set_server_bind', { bind: '0.0.0.0:7878' });
    await p.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab(null))`);
    await open(p, 'connection');
    await shot('.lan-toggle', 'lan-on');
    check(await p.eval(`${q('#home-network [role=switch]')}.getAttribute('aria-checked') === 'true' && !${q('#home-network .setting-answer')} && !/restart|start it again|IPv4/i.test(${q('.lan-toggle')}.textContent) && !${q('.lan-toggle code')}`), `${tag}: on is on, without a word about restarts, interfaces or commands`);
    await shot('.remote-status.on', 'remote-on');
    check(await p.eval(`${q('.remote-status .strong')}.textContent === 'On · Cloudflare connected' && ${q('.remote-status')}.textContent.includes('end-to-end encryption')`), `${tag}: connected state and scope are explicit`);
    check(await p.eval(`(() => {
      const card = ${q('.remote-status.on')}, address = card.querySelector('.mono'), remove = card.querySelector('button');
      return card.querySelector('[role=status]').textContent === 'On · Cloudflare connected' && card.textContent.match(/Cloudflare/g).length === 1 &&
        address.textContent === 'https://tessera.example.com' && address.offsetHeight < 25 && remove.getBoundingClientRect().right >= card.getBoundingClientRect().right - 16 &&
        remove.offsetHeight ${mobile ? '>= 44' : '=== 32'};
    })()`), `${tag}: one live Cloudflare status, an intact address and Remove on the right`);
    await p.clickText('.remote-status button', 'Remove remote access');
    check(await p.eval(`${q('.remote-panel form')}.textContent.includes("doesn't cancel your domain or account") && ${q('.remote-panel form')}.textContent.includes('device key')`), `${tag}: removal explains the provider-side effect before submitting`);
    await p.clickText('.remote-panel form button', 'Cancel');
    await shot('.web-access', 'web');
    check(await p.eval(`${q('#browser-access .setting-text')}.offsetWidth > 140 && ${q('#browser-access [role=switch]')}.getBoundingClientRect().right <= innerWidth`), `${tag}: browser access keeps readable lines next to the switch`);
    await p.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab(null))`);
    for (const [error, title, action] of [
      ['Unreachable', "Can't reach your server", 'Retry now'],
      ["the server failed to prove its identity: its key doesn't match the one saved when pairing; pair again", "The saved server key doesn't match", 'Pair again'],
      ['This server only accepts end-to-end encrypted connections from the network.', 'Use a current Tessera app', 'Get the latest app'],
      ['this server is too old for end-to-end encryption; update it', 'This server needs an update', 'Server update instructions'],
    ]) {
      await p.eval(`__mod('lib/store.ts').then(m => { m.setState('conn', {state:'offline',error:${JSON.stringify(error)}}); m.setState('everConnected',false); })`);
      await p.waitFor(q('.connect-screen'));
      check(await p.eval(`${q('.connect-screen h1')}.textContent === ${JSON.stringify(title)} && JSON.stringify([...document.querySelectorAll('.connect-actions button')].map(b=>b.textContent.trim())) === ${JSON.stringify(JSON.stringify([action]))}`), `${tag}: ${title} has one remedy`);
    }
    check(!p.errors.length, `${tag} no page errors`, p.errors);
    ws.close();
    await p.close();
  }
  finish();
});
