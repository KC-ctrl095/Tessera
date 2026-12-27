// Web & voice settings against the mock, including a synthetic Android shell.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const rpc = (p, method, params) => p.eval(`__mod('lib/store.ts').then(m => m.call(${JSON.stringify({ method, params })}))`);
const settings = (p, target) => p.eval(`__mod('lib/ui.ts').then(m => m.openSettings(${JSON.stringify(target)}))`);
const text = (p, sel) => p.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`);
const exists = (sel) => `!!document.querySelector(${JSON.stringify(sel)})`;
const activate = (p, sel) => p.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
const select = (p, sel, value, event = 'change') => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true })); })()`);
const capture = async (p, sel, name) => {
  await p.waitFor(exists(sel));
  await p.eval(`(() => {
    const row = document.querySelector(${JSON.stringify(sel)});
    const body = row.closest('.settings-body');
    if (!body) return;
    body.dispatchEvent(new WheelEvent('wheel'));
    body.scrollTop += row.getBoundingClientRect().top - body.getBoundingClientRect().top - 12;
  })()`);
  await sleep(240);
  await p.shot(`${SHOTS}/${name}.png`);
};

async function phone(p) {
  const token = (await (await fetch(`${MOCK}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '123456', device_name: 'Media Android fixture' }) })).json()).token;
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const callbacks = new Map(), listeners = new Map(), waiting = new Map(); let id = 0, ws;
    const emit = (event, payload) => callbacks.get(listeners.get(event))?.({ event, id: 1, payload });
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
      transformCallback(cb) { callbacks.set(++id, cb); return id; }, unregisterCallback(key) { callbacks.delete(key); },
      async invoke(cmd, args = {}) {
        switch (cmd) {
          case 'plugin:event|listen': listeners.set(args.event, args.handler); return args.handler;
          case 'plugin:event|unlisten': return null;
          case 'servers_get': return { servers: [{ id: 'srv_mock', name: 'Mock', endpoints: [location.origin], headers: {}, token: '', serverKey: '', deviceName: 'Media Android fixture' }], active: 'srv_mock' };
          case 'server_connect':
            if (!ws) {
              ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(${JSON.stringify(token)}));
              ws.onopen = () => emit('tessera://status', { state: 'connected', serverId: 'srv_mock', endpoint: location.origin, encrypted: true, epoch: 1 });
              ws.onmessage = ({ data }) => { const { id, event, error, result } = JSON.parse(data); if (event) emit('tessera://event', event); else { const w = waiting.get(id); waiting.delete(id); if (error) w?.reject(error); else w?.resolve(result ?? null); } };
            }
            return null;
          case 'rpc': return new Promise((resolve, reject) => { const key = ++id; waiting.set(key, { resolve, reject }); ws.send(JSON.stringify({ id: key, ...args.request })); });
          case 'voice_status': return { listen: true, speak: true };
          case 'assistant_take_pending': return { pending: false, listen: false };
          case 'servers_save': case 'app_resumed': case 'assistant_watch': case 'server_disconnect': case 'notifications_get': case 'notifications_seen': case 'notifications_take_opened': return null;
          default: throw 'command ' + cmd + ' not found';
        }
    } };
  })()` });
  await p.goto(APP);
  await p.waitFor(exists('.workspace'), 120000);
}

// Where a thing stands is the first grey line under its name.
const answerIs = (row, value) => {
  const line = `document.querySelector(${JSON.stringify(`${row} .setting-help > span`)})?.textContent`;
  return value instanceof RegExp ? `${value}.test(${line} ?? '')` : `${line} === ${JSON.stringify(value)}`;
};
const waitAnswer = (p, row, value) => p.waitFor(answerIs(row, value));
const confirm = '.dialog-actions button[type=submit]';
const cancel = '.dialog-actions .btn:not([type=submit])';
const voiceSave = '#set-voice .sticky-actions button[type=submit]';
const voiceMore = '#set-voice .disclosure';
const off = /^Off\. (This server has 1\.0 GB of memory|They can still open on your computers)/;
const voiceRoute = '#voice-route select';

async function decisions(p, width) {
  const web = '#web-search-first';
  const service = (name) => `[...document.querySelectorAll('.search-choice [role=radio]')].find(b => b.querySelector('.perm-label').textContent.startsWith(${JSON.stringify(name)}))`;
  check(await p.eval(`${service('Your SearXNG')}.getAttribute('aria-checked') === 'true'`) && await p.eval(answerIs(web, 'If it fails or finds nothing: Brave Search, then Tavily, then DuckDuckGo.')), `${width}: the first service is marked, and those after it stand in their order`, await text(p, web));
  check(!/Private and dependable|keeps your searches private/i.test(await text(p, '.media-search')), `${width}: no absolute privacy claim`);
  await activate(p, `${web} .setting-disclose`);
  check(/Searches from private chats go there too/.test(await text(p, web)), `${width}: Details says what goes there`);
  const address = '.search-own input[type=url]';
  await select(p, address, 'https://other.example.com', 'input');
  await p.clickText('.settings-body .disclosure', 'Search service keys');
  await activate(p, '.search-key button[type=button]');
  await p.waitFor(answerIs(web, 'If it fails or finds nothing: Tavily, then DuckDuckGo.'));
  check((await rpc(p, 'get_web_search')).searxng_url === 'https://search.example.com' && await p.eval(`document.querySelector('${address}').value === 'https://other.example.com'`), `${width}: a key removal updates the ones after it without saving or clearing a typed address`);
  // Another service counts at once, and the SearXNG stays known: it is still asked after that one.
  await p.eval(`${service('DuckDuckGo')}.click()`);
  await p.waitFor(answerIs(web, 'If it fails or finds nothing: Your SearXNG, then Tavily.'));
  const picked = await rpc(p, 'get_web_search');
  check(picked.search === 'duckduckgo' && picked.searxng_url === 'https://search.example.com' && !await p.eval(exists(address)), `${width}: a tap saves the first service and keeps the address`, picked);
  await p.eval(`${service('Automatic')}.click()`);
  await p.waitFor(`${service('Automatic (Your SearXNG)')}?.getAttribute('aria-checked') === 'true'`);
  check((await rpc(p, 'get_web_search')).search === 'auto' && await p.eval(`document.querySelectorAll('.search-choice [aria-checked=true]').length === 1`), `${width}: Automatic is a choice of its own and names what it asks first`);
  await p.eval(`${service('Your SearXNG')}.click()`);
  await p.waitFor(exists(address));

  const browser = '#server-web-browser';
  check(/Off/.test(await text(p, browser)) && /1\.0 GB/.test(await text(p, browser)), `${width}: low-memory server explains the saved Off state`);
  await activate(p, `${browser} [role=switch]`);
  await waitAnswer(p, browser, 'Starts when needed');
  await activate(p, `${browser} [role=switch]`);
  await waitAnswer(p, browser, off);
  await rpc(p, 'mock_browser_memory', { ram: null });
  await rpc(p, 'set_browser', { enabled: false });
  await settings(p, 'general'); await settings(p, 'web');
  await waitAnswer(p, browser, off);
  await activate(p, `${browser} [role=switch]`);
  await waitAnswer(p, browser, 'Starts when needed');
  check(await p.eval(exists(`${browser} [role=switch][aria-checked=true]`)), `${width}: normal-memory server keeps its On switch mounted`);
  await activate(p, `${browser} [role=switch]`);
  await waitAnswer(p, browser, off);
  const sites = '#browser-private-sites';
  await select(p, `${sites} textarea`, 'http://localhost:3000', 'input');
  await activate(p, `${sites} button.btn`);
  await p.waitFor(exists(confirm));
  check(/any chat/.test(await text(p, '.dialog-body')), `${width}: adding an address explains the all-chat effect before saving`);
  await activate(p, cancel);
  check(!(await rpc(p, 'get_browser')).private_sites?.length, `${width}: cancel does not add a private site`);
  await activate(p, `${sites} button.btn`);
  await activate(p, confirm);
  await p.waitFor(`__mod('lib/store.ts').then(m => m.call({method:'get_browser'})).then(b => b.private_sites?.[0] === 'http://localhost:3000')`);

  await waitAnswer(p, '#voice-recognition', 'Works · this server');
  await waitAnswer(p, '#voice-reply', /^Works · .*Lessac.*, this server$/);
  check(!await p.eval(exists(voiceRoute)) && !await p.eval(exists('#set-voice-preparation')), `${width}: routing is readable before opening Advanced`);
  await activate(p, voiceMore);
  await select(p, voiceRoute, 'device');
  check(await p.eval(answerIs('#voice-recognition', 'Works · this server')), `${width}: a draft does not change the displayed saved route`);
  await select(p, voiceRoute, 'server');
  await activate(p, '#voice-recordings [role=switch]');
  check(!(await rpc(p, 'get_voice')).keep_audio, `${width}: retention waits for Save`);
  await activate(p, voiceSave);
  await p.waitFor(`!${exists(voiceSave)}`);
  const retained = await rpc(p, 'get_voice');
  check(retained.keep_audio && retained.engine === 'server', `${width}: saved server route retains recordings`);
  await rpc(p, 'transcribe', { engine: 'server', audio: Buffer.alloc(256).toString('base64'), mime: 'audio/wav' });
  const deletion = '#set-voice .voice-delete';
  await p.waitFor(exists(deletion));
  await activate(p, deletion);
  await p.waitFor(exists(confirm));
  check(await p.eval(`Array.from(document.querySelectorAll('.modal h2')).some(h => h.textContent === 'Delete 1 saved recording?')`) && /Chat text and copies/.test(await text(p, '.dialog-body')), `${width}: deletion confirms count and scope`);
  await activate(p, cancel);
  check((await rpc(p, 'get_voice')).kept === 1, `${width}: cancel keeps the recording`);
  await activate(p, deletion);
  await activate(p, confirm);
  await p.waitFor(`!${exists(deletion)}`);
  check((await rpc(p, 'get_voice')).kept === 0, `${width}: confirmed deletion clears saved audio`);

  await select(p, '#voice-language select', 'fr');
  await activate(p, '#set-voice-preparation .setting-disclose');
  await activate(p, '#set-voice-preparation .setting-details-body button');
  await p.waitFor(`__mod('lib/store.ts').then(m => m.call({method:'mock_voice', params:{}})).then(v => v.requests.some(r => r.method === 'install_voice'))`);
  check((await rpc(p, 'get_voice')).language !== 'fr' && await p.eval(exists(voiceSave)), `${width}: Check now downloads using saved settings and keeps the draft`);
  await select(p, '#voice-language select', retained.language);
  await select(p, voiceRoute, 'openrouter');
  check(!await p.eval(exists('[data-voice-preview]')), `${width}: no paid preview with a merely drafted cloud route`);
  await activate(p, voiceSave);
  await waitAnswer(p, '#voice-reply', 'Works · Sarah, OpenRouter');
  await select(p, '#voice-cloud-reply select', 'george');
  await select(p, '#voice-language select', 'fr');
  await p.eval(`window.__preview = { plays: 0, pauses: 0 }; window.Audio = class { play() { __preview.plays++; return Promise.resolve(); } pause() { __preview.pauses++; } removeAttribute() {} load() {} };`);
  await activate(p, '[data-voice-preview]');
  await p.waitFor(`__preview.plays === 1`);
  const result = await rpc(p, 'mock_voice', {});
  const last = result.requests.at(-1);
  check(last.method === 'speak' && last.engine === 'openrouter' && last.voice === 'sarah' && result.config.openrouter_voice === 'sarah' && result.config.language !== 'fr', `${width}: paid preview only uses saved voice and never commits drafts`);
  await activate(p, '[data-voice-preview]');
  check(await p.eval(`__preview.pauses > 0 && document.querySelector('#voice-cloud-reply select').value === 'george' && document.querySelector('#voice-language select').value === 'fr'`), `${width}: stop preview stops playback and leaves both edits`);
}

run(async () => {
  const c = await wsClient('Media settings fixture');
  for (const [width, height] of [[344, 882], [412, 915], [840, 900], [1440, 900]]) {
    await mock('/__mock/reset');
    const p = await device();
    await p.viewport(width, height, width < 1000);
    await signIn(p, 'Media settings fixture');
    await rpc(p, 'save_web_search', { search: 'searxng', searxng_url: 'https://search.example.com' });
    await rpc(p, 'set_search_key', { provider: 'brave', key: 'mock-brave' });
    await rpc(p, 'set_search_key', { provider: 'tavily', key: 'mock-tavily' });
    await p.eval(`window.SpeechRecognition = class {}; Object.defineProperty(window, 'speechSynthesis', { value: { getVoices: () => [{ localService: false, lang: 'en-US' }] } }); true`);
    await rpc(p, 'set_browser', { private_sites: [] });
    await rpc(p, 'mock_browser_memory', { ram: 1073741824 });
    await rpc(p, 'mock_voice', { preparation: 'ready', openrouter_key: true });
    await settings(p, 'web');
    await p.waitFor(exists('#web-search-first'));
    const shots = async (name, sel) => {
      for (const theme of ['dark', 'light']) {
        await p.theme(theme);
        await capture(p, sel, `after-${name}-${width}-${theme}`);
        check(await p.eval(`document.documentElement.scrollWidth <= innerWidth + 1`), `${name} ${width} ${theme}: no horizontal page overflow`);
      }
    };
    await shots('search', '#web-search-first');
    await shots('browser', '#server-web-browser');
    await shots('voice', '#set-voice');
    await decisions(p, width);
    // The other voice and language were only drafted: Settings asks before they are lost.
    await p.key('Escape', 'Escape', 0, 27);
    await p.waitFor(exists(confirm));
    check(await p.eval(`Array.from(document.querySelectorAll('.modal h2')).some(h => h.textContent === 'Discard changes?')`), `${width}: leaving with drafts asks first`);
    await activate(p, confirm);
    await p.waitFor(`!${exists('.settings-body')}`);
    const cfg = await rpc(p, 'get_voice');
    check(cfg.openrouter_voice === 'sarah' && cfg.language !== 'fr', `${width}: drafts that were discarded changed nothing`);
    await rpc(p, 'save_voice', { config: { ...cfg, engine: 'off' } });
    // Voice off offers no conversation: the microphone is the one tap that asks which voice to use.
    await p.waitFor(`${exists('[aria-label="Voice input"]')} && !${exists('[aria-label="Start voice conversation"]')}`);
    await p.click('[aria-label="Voice input"]');
    await p.waitFor(`!Array.from(document.querySelectorAll('.toast')).some(t => t.textContent.includes('Voice settings saved'))`);
    await shots('voice-choice', '.voice-choice');
    await rpc(p, 'save_voice', { config: { ...cfg, keep_audio: false, engine: 'auto' } });
    await p.close();

    const a = await device();
    await a.viewport(width, height, true);
    await phone(a);
    await settings(a, 'voice');
    await a.waitFor(exists('#set-voice form'));
    await waitAnswer(a, '#voice-recognition', 'Works · this device');
    await waitAnswer(a, '#voice-reply', 'Works · offline voice, this device');
    check(!await a.eval(exists('#set-phone-assistant')), `${width}: phone assistant is one step deeper`);
    await activate(a, voiceMore);
    await sleep(300);
    const facts = await a.eval(`Array.from(document.querySelectorAll('.media-assistant-facts p'), p => p.textContent)`);
    check(facts.length === 3 && /assistant shortcut/.test(facts[0]) && /while it's locked/.test(facts[1]) && /turn it off/.test(facts[2]), `${width}: phone assistant explains shortcut, lock and off in three lines`);
    await select(a, '#set-phone-assistant select', 'continue');
    check(await a.eval(`__mod('lib/phoneAssistant.ts').then(m => m.assistantChoice() === 'continue')`), `${width}: assistant chat choice saves only on this phone`);
    await select(a, '#set-phone-assistant select', 'recent');
    for (const theme of ['dark', 'light']) {
      await a.theme(theme);
      await capture(a, '#set-phone-assistant', `after-phone-assistant-${width}-${theme}`);
      check(await a.eval(`document.querySelector('[aria-label="Assistant chat"]').getBoundingClientRect().height >= 44`), `assistant ${width} ${theme}: picker has a 44px target`);
    }
    await a.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab(null))`);
    await a.waitFor(`!document.querySelector('.settings-layout')`);
    await a.eval(`__mod('lib/ui.ts').then(m => m.openSettings())`);
    await a.waitFor(exists('.settings-search input'));
    await a.eval(`(() => { const input = document.querySelector('.settings-search input'); input.value = 'Samsung side button'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const shortcut = '[data-setting-result="set-phone-assistant"]';
    await a.waitFor(exists(shortcut));
    await a.click(shortcut);
    check(await a.waitFor(`document.activeElement?.id === 'set-phone-assistant'`), `assistant ${width}: Android search opens the assistant setting`);
    await a.close();
  }
  await c.rpc('mock_browser_memory', { ram: null });
  c.close();
  finish();
});
