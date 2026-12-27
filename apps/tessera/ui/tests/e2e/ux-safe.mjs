// Settings → Privacy & safety and its pages: screenshots and regression checks against synthetic fixtures.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const phase = 'after';
const node = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
const ui = (p, code) => p.eval(`__mod('lib/ui.ts').then(u => { ${code} })`);
const open = async (p, tab, sel) => {
  await ui(p, `u.setDrawerOpen(false); u.openSettings(${JSON.stringify(tab)});`);
  await p.waitFor(node(sel));
  await p.eval(`(${node(sel)}).scrollIntoView({ block: 'start', behavior: 'instant' })`);
  await sleep(260);
};

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('SAFE fixture');
  const rpc = async (method, params) => {
    const r = await ws.rpc(method, params);
    if (r.error) throw new Error(r.error.message);
    return r.result;
  };
  await rpc('save_secret', { name: 'EXAMPLE_LOGIN', kind: 'login', description: 'Example login', fields: { username: 'fixture', password: 'fixture-only' }, hosts: ['example.test'], ask: true });
  await rpc('set_terminal_settings', { settings: { access: 'sandboxed', idle_minutes: 30 } });
  await rpc('set_security', { secret_saving: 'ask' });
  for (const [w, h] of [[344, 827], [412, 915], [840, 1104], [1440, 900]]) {
    const p = await device();
    await p.viewport(w, h, w < 1000, 1);
    await signIn(p, `SAFE ${w}`);
    for (const theme of ['dark', 'light']) {
      const tag = `${w}-${theme}`;
      const shot = (which) => w !== 840 ? p.shot(`${SHOTS}/${phase}-${which}-${tag}.png`) : Promise.resolve();
      const fits = async (sel, which) => check(await p.eval(`(() => { const e = ${node(sel)}; return !!e && e.scrollWidth <= e.clientWidth + 1; })()`), `${tag}: ${which} fits`);
      await p.theme(theme);
      await open(p, 'safety', '#new-chat-permission');
      await fits('.settings-body', 'privacy and safety');
      await shot('safety');
      const cards = await p.eval(`(() => {
        const cards = [...document.querySelectorAll('#new-chat-permission .perm-card')];
        const rects = cards.map(e => e.getBoundingClientRect());
        return { labels: cards.map(e => e.querySelector('.perm-label').textContent), icons: cards.map(e => !!e.querySelector('.perm-top svg')),
          twoByTwo: rects.length === 4 && rects[0].y === rects[1].y && rects[2].y === rects[3].y && rects[2].y > rects[0].y,
          singleRow: rects.every(r => r.y === rects[0].y), targets: rects.every(r => r.width >= 44 && r.height >= 44),
          checked: cards.filter(e => e.matches('.on') && e.querySelector('input').checked).length };
      })()`);
      check(cards.labels.join('|') === 'Default|Ask me|YOLO|Read-only' && cards.icons.every(Boolean) && (w < 840 ? cards.twoByTwo : cards.singleRow) && cards.targets && cards.checked === 1, `${tag}: four marked presets with icons and 44px targets, two by two on narrow screens`, cards);
      await p.click('#new-chat-permission .setting-disclose');
      check(await p.eval(`document.querySelector('#new-chat-permission .setting-details-body').innerText.includes("On a server that can't protect commands fully, Default and YOLO work like Ask me")`), `${tag}: Details explains the effective cap`);
      await p.click('#new-chat-permission .setting-disclose');
      const selected = () => p.eval(`document.querySelector('#new-chat-permission input:checked')?.value`);
      const pick = (v) => p.click(`#new-chat-permission input[value="${v}"]`);
      for (const mode of ['ask', 'read_only', 'auto', 'default']) {
        await pick(mode);
        // Asked each time here: it is about every new chat.
        if (mode === 'auto') {
          await p.waitFor(node('.dialog-actions button[type=submit]'));
          const warning = await p.eval(`(() => {
            const modal = document.querySelector('.modal[aria-label="Turn on YOLO for new chats?"]');
            return { text: modal.innerText, height: modal.offsetHeight, actions: [...modal.querySelectorAll('.dialog-actions .btn')].map(b => b.offsetHeight) };
          })()`);
          check(['works without asking you', 'runs commands', 'deletes files', 'the internet', 'your saved passwords', 'What would wipe the computer stays blocked.'].every(s => warning.text.includes(s)) && !/Automatic|Ask me|this server/.test(warning.text), `${tag}: the question says what it does and what stays blocked, without a mode that isn't there`, warning);
          check(warning.actions.every(h => w < 1000 ? h >= 44 : h === 32) && warning.height <= (w === 344 ? 270 : 230), `${tag}: compact confirmation with touch or pointer actions`, warning);
          await sleep(260);
          await shot('safety-confirm');
          await p.click('.dialog-actions button[type=submit]');
        }
        await p.waitFor(`document.querySelector('#new-chat-permission input:checked')?.value === ${JSON.stringify(mode)}`);
        check((await rpc('get_security')).default_permission === mode, `${tag}: ${mode} is confirmed by the server`);
        if (mode === 'auto') check(await p.eval(`document.querySelector('#new-chat-permission .safe-yolo')?.innerText.includes('Runs commands, changes files and uses the internet without asking')`), `${tag}: the effective YOLO preset keeps its warning visible`);
      }
      await p.eval(`__mod('lib/backend.ts').then(({ backend }) => {
        const call = backend.call;
        backend.call = function (req, ...rest) {
          if (req.method === 'set_security' && req.params?.default_permission === 'read_only') return new Promise((_, fail) => { window.safeFail = () => fail(new Error('Fixture refused save')); });
          return call.call(this, req, ...rest);
        };
        window.safeRestore = () => { backend.call = call; };
      })`);
      await pick('read_only');
      await p.waitFor('!!window.safeFail');
      check(await selected() === 'default', `${tag}: pending save keeps the prior preset`);
      await p.eval('window.safeFail(); window.safeRestore(); delete window.safeFail;');
      await p.waitFor(`document.querySelector('#new-chat-permission [role=alert]')?.textContent.includes("Couldn't save. Still showing Default.")`);
      check(await selected() === 'default' && (await rpc('get_security')).default_permission === 'default', `${tag}: failed save leaves the prior preset and explains it inline`);
      await p.eval(`document.querySelector('.toast-x[aria-label=Dismiss]')?.click()`);
      if (w === 1440) {
        // Current mock lacks the effective cap in its reply. Supply the same reply as config.rs on an incomplete Automatic sandbox.
        await p.eval(`__mod('lib/backend.ts').then(({ backend }) => {
          const call = backend.call;
          backend.call = async function (req, ...rest) {
            const info = await call.call(this, req, ...rest);
            if (req.method === 'get_security' || req.method === 'set_security') return { ...info, sandbox_complete: false, sandbox_status: 'partial (fixture)', default_permission: info.default_permission === 'read_only' ? 'read_only' : 'ask' };
            return info;
          };
          window.safeRestore = () => { backend.call = call; };
        })`);
        await ui(p, "u.setSettingsTab(null);");
        await open(p, 'safety', '#new-chat-permission');
        await p.waitFor(`document.querySelector('#new-chat-permission').textContent.includes('This server allows Ask me at most')`);
        await pick('auto');
        await p.waitFor(node('.dialog-actions button[type=submit]'));
        check(await p.eval(`document.querySelector('.dialog-text').textContent.endsWith('For now this server still asks before each command: it can’t protect them fully.')`), `${tag}: where the server can't protect commands, the question says that it goes on asking`);
        await p.click('.dialog-actions button[type=submit]');
        await p.waitFor(`document.querySelector('#new-chat-permission .safe-presets').getAttribute('aria-busy') === 'false'`);
        check(await selected() === 'ask' && (await rpc('get_security')).default_permission === 'auto', `${tag}: shows Ask me when YOLO was requested but isn't effective`);
        await p.eval('window.safeRestore()');
        await rpc('set_security', { default_permission: 'default' });
      }
      await open(p, 'commands', '#sec-sandbox');
      await fits('.settings-body', 'command access');
      await shot('commands');
      await open(p, 'terminal', '.term-settings');
      await fits('.settings-body', 'terminal settings');
      await shot('terminal');
      await p.click('#server-terminal-access [data-access="full"]');
      await p.waitFor(node('.dialog-text'));
      check(await p.eval(`document.querySelector('.dialog-text').textContent.includes('all paired apps until you change it again')`), `${tag}: widening terminal access names the lasting policy`);
      await p.click('.dialog-actions .btn:not([type=submit])');
      check((await rpc('terminal_status')).settings.access === 'sandboxed', `${tag}: cancel leaves the server terminal setting alone`);
      // Turned on: the button says yes to what is asked.
      await rpc('set_terminal_settings', { settings: { access: 'off', idle_minutes: 30 } });
      await open(p, 'safety', '#new-chat-permission');
      await open(p, 'terminal', '.term-settings');
      await p.click('#server-terminal-access [data-access="sandboxed"]');
      await p.waitFor(node('.dialog-text'));
      await sleep(260);
      const asks = await p.eval(`(() => { const m = document.querySelector('.dialog-text').closest('.modal'); return [m.getAttribute('aria-label'), m.querySelector('.dialog-actions button[type=submit]').textContent.trim()]; })()`);
      check(asks.join(' ') === 'Allow sandboxed terminals on this server? Allow terminals', `${tag}: turning terminals on is asked and answered in the same words`, asks);
      await shot('terminal-on');
      await p.click('.dialog-actions button[type=submit]');
      let access = '';
      for (let i = 0; i < 40 && access !== 'sandboxed'; i++) { await sleep(50); access = (await rpc('terminal_status')).settings.access; }
      check(access === 'sandboxed', `${tag}: …and they are on`, access);
      await open(p, 'secrets', '.cred-machines');
      await fits('.settings-body', 'password settings');
      await shot('passwords');
      await p.click('.cred-add');
      await p.clickText('.menu-item', 'Login');
      await p.waitFor(node('.secret-card form'));
      await p.eval(`(${node('.secret-card')}).scrollIntoView({ block: 'start', behavior: 'instant' })`);
      await sleep(260);
      await fits('.secret-card', 'add login');
      await shot('add-login');
      const form = '.secret-card .secret-editor';
      const formNode = node(form);
      const detail = form + ' .safe-secret-details';
      check(await p.eval(`!${node(detail)}.open && [...${formNode}.querySelectorAll('input')].filter(e => !e.closest('.safe-secret-details') && e.getAttribute('aria-label')).map(e => e.getAttribute('aria-label')).join() === 'Username,Password'`), `${tag}: add login shows only the common login fields up front`);
      await p.click(detail + ' summary');
      check(await p.eval(`${node(detail)}.open && ${node(detail)}.textContent.includes('Sites for browser sign-in') && ${node(detail)}.textContent.includes('Commands can still send it anywhere')`), `${tag}: site row states both limits`);
      await p.click(form + ' .cred-ask .toggle');
      check(await p.eval(`${node(form + ' .access-mode')}?.textContent.includes('Any chat') && ${node(form + ' .cred-ask')}?.textContent.includes('No chat asks before a command uses it')`), `${tag}: asking off keeps the audience accurate`);
      await p.clickText(form + ' .access-mode', 'Only these bots');
      await p.clickText(form + ' .access-bot', 'Forge');
      check(await p.eval(`!${node(form + ' .cred-ask')} && ${node(form + ' .access')}?.textContent.includes('without asking first')`), `${tag}: bots-only has no separate command prompt`);
      await p.clickText('.cred-machines [role=radio]', 'All');
      await p.waitFor(node('.dialog-text'));
      check(await p.eval(`document.querySelector('.dialog-text').textContent.includes('including computers you add later')`), `${tag}: all computers includes future ones before confirmation`);
      await p.click('.dialog-actions .btn:not([type=submit])');
      await p.clickText('.secret-card .form-actions button', 'Cancel');
      await p.waitFor(node('.dialog-actions'));
      await p.clickText('.dialog-actions button', 'Discard changes');
      await p.waitFor(`!${node('.dialog-actions')} && !${node('.secret-card .form-actions')}`);
      await ui(p, 'u.setSettingsTab(null);');

      const sid = (await rpc('create_session', { title: 'Example approval' })).id;
      await rpc('update_session', { session_id: sid, permission: 'ask' });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(sid)}, { pane: m.workspace.focused() }))`);
      await sleep(450);
      await rpc('send', { session_id: sid, content: [{ type: 'text', text: 'delete the build cache please' }] });
      await p.waitFor(node('.approval'), 15000);
      await fits('.approval', 'approval');
      const approval = await p.eval(`(() => {
        const card = document.querySelector('.approval');
        const at = [...card.querySelectorAll('[data-answer]')].map(b => { const r = b.getBoundingClientRect(); return [b.dataset.answer, Math.round(r.left), Math.round(r.right), Math.round(r.top)]; });
        return { text: card.innerText, height: card.offsetHeight, controls: [...card.querySelectorAll('button')].map(b => [b.offsetWidth, b.offsetHeight]), at };
      })()`);
      check(approval.text.includes('Allow once') && approval.text.includes('Allow project folder deletes in this chat') && !/session/i.test(approval.text), `${tag}: once and for this chat stay explicit`, approval);
      // Each as tall as a finger. On a phone the answers fill the card, the one for the whole chat under the other two, and Details has the last row.
      check(approval.controls.length === 4 && approval.controls.every(([width, height]) => width >= 44 && (w < 1000 ? height >= 44 : height >= 28 && height <= 32)) && approval.height <= { 344: 310, 412: 292, 840: 245, 1440: 225 }[w], `${tag}: compact approval, controls sized for touch or pointer`, approval);
      const [once, all, deny] = ['allow', 'allow_session', 'deny'].map((answer) => approval.at.find(([a]) => a === answer) ?? []);
      check(once[3] === deny[3] && (w < 500 ? Math.abs(once[2] - once[1] - (deny[2] - deny[1])) <= 1 && all[3] > once[3] && all[1] === once[1] && all[2] === deny[2] : all[3] === once[3]), `${tag}: ${w < 500 ? 'the two short answers side by side, the long one under them, as wide as both' : 'the three answers in one row'}`, approval.at);
      await sleep(260);
      await shot('approval');
      await p.click('.approval .need-details');
      check(await p.eval(`document.querySelector('.approval .need-details').getAttribute('aria-expanded') === 'true' && [...document.querySelectorAll('.approval .need-more dd')].some(d => d.textContent === 'bash') && document.querySelectorAll('.approval .need-more .need-exact').length === 1 && document.querySelector('.approval .need-more .need-exact').textContent === JSON.stringify({ command: 'rm -rf previews drafts' }, null, 2)`), `${tag}: Details name the tool and have its exact arguments once, without a fused tool prefix`);
      check(await p.eval(`/Allowed in this chat, that covers \\S/.test(document.querySelector('.approval .need-more').innerText)`), `${tag}: Details say what the chat's yes covers`);
      await shot('approval-details');
      await p.click('.approval [data-answer="deny"]');

      const keyChat = (await rpc('create_session', { title: 'Example saved key' })).id;
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(keyChat)}, { pane: m.workspace.focused() }))`);
      await sleep(450);
      await rpc('send', { session_id: keyChat, content: [{ type: 'text', text: 'Use my OpenAI key sk-proj-' + 'Ab3Cd5Ef7Gh9Ij1Kl3Mn5Op7Qr9St in this chat' }] });
      await p.waitFor(node('.secret-ask-title'), 15000);
      check(await p.eval(`document.querySelector('.secret-ask').textContent.includes('other eligible chats') && [...document.querySelectorAll('.secret-ask-actions button')].some(e => e.textContent.includes('Keep in this chat'))`), `${tag}: save and chat-only scope are explicit`);
      await p.eval(`(${node('.secret-ask-title')}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
      await sleep(260);
      await fits('.secret-ask', 'password choice in chat');
      await shot('password-in-chat');
    }
    check(p.errors.length === 0, `${w}: no browser errors`, p.errors);
    await p.close();
  }
  ws.close();
  finish();
});
