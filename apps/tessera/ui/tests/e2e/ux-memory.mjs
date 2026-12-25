import { SHOTS, check, device, finish, mock, openMore, run, signIn, sleep } from './cdp.mjs';

const q = JSON.stringify;
const el = s => `document.querySelector(${q(s)})`;
const ui = (p, code) => p.eval(`__mod('lib/ui.ts').then(m => m.${code})`);
const rpc = (p, method, args) => p.eval(`__mod('lib/store.ts').then(m => m.call(${q({method,params:args})}))`);
const open = (p, id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${q(id)}, {pane:m.workspace.focused()}))`);
const search = '.settings-search input';
const now = '.pane.focused .turn-fold-now';
const stop = '.pane.focused .send-btn.stop';
const member = 'bot_forge1';
const confirm = '[role="dialog"][aria-label="Stop everything?"]';
const general = 'Prefers short answers.\n§\nUses metric units.';
const personal = 'Takes piano lessons.\n§\nVisits family on Sundays.';
const sep = '\n§\n';
const common = '.profile-shelf[data-shelf="user"]';
const privateShelf = '.profile-shelf[data-shelf="personal"]';
const result = id => `[data-setting-result="${id}"]`;
const notice = 'Existing bots can still read Personal. Change access in each bot’s settings.';
const dismiss = 'button[aria-label="Dismiss personal shelf notice"]';

async function scenario(w, h, theme) {
  const tag = `${w}-${theme}`;
  await mock('/__mock/reset?existing_bots_keep_personal=1');
  const p = await device();
  const shot = async (name, sel) => {
    if (sel) await p.eval(`${el(sel)}.scrollIntoView({block:'center',behavior:'instant'})`);
    await p.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:1, y:1});
    await p.eval('document.fonts.ready.then(() => true)');
    await sleep(250);
    await p.shot(`${SHOTS}/${name}-${tag}.png`);
  };
  const find = async text => p.eval(`(() => { const s = ${el(search)}; s.value = ${q(text)}; s.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  try {
    await p.viewport(w,h,w < 1000,w < 1000 ? 2 : 1);
    await signIn(p, `Integration ${tag}`);
    await p.theme(theme);
    await rpc(p,'set_memory',{target:'user',content:general});
    await rpc(p,'set_memory',{target:'personal',content:personal});
    await ui(p, "openSettings('memory')");
    await p.waitFor(el('.kept-lists'));
    check(await p.eval(`!${el('.mem-text')} && !${el('.skill-list')}`), `${tag}: the text editor and the skill list are folded away`);
    check(await p.eval(`(() => {
      const rows = [...document.querySelectorAll('.ux-know-memory .disclosure')];
      return rows.length === 4 && rows.every(r => r.ariaExpanded === 'false' && r.offsetHeight >= 44 && r.scrollWidth <= r.clientWidth) &&
        !document.querySelector('.profile-shelf li, .shelf-actions') && !document.body.textContent.includes('piano') &&
        [...document.querySelectorAll('.shelf-count')].every(e => /^(\\d+|None)$/.test(e.innerText)) &&
        [...document.querySelectorAll('.shelf-count')].slice(0, 2).map(e=>e.innerText).join('|') === '2|2';
    })()`), `${tag}: only four folded rows, how many but no entry text or actions`);
    await shot('memory', '.kept-lists');
    for (const shelf of [common, privateShelf]) await p.click(`${shelf} .disclosure`);
    check(await p.eval(`(() => {
      const sections = [${el(common)}, ${el(privateShelf)}];
      return sections.map(s => s.getAttribute('aria-label')).join('|') === 'Shared profile|Personal' && sections.every(s => s.querySelectorAll('li').length === 2 && s.scrollWidth <= s.clientWidth &&
        [...s.querySelectorAll('li')].every(li => [...li.querySelectorAll('button')].map(b => b.ariaLabel.split(':')[0]).join() === 'Edit,Delete') &&
        [...s.querySelectorAll('li button')].every(b => b.offsetHeight >= ${w < 1000 ? 44 : 28} && b.offsetWidth >= ${w < 1000 ? 44 : 28}) && !s.textContent.includes('§'));
    })()`), `${tag}: lists of entries, each with Edit and Delete, no overflow and no sign of how they are stored`);
    await shot('memory-open', privateShelf);
    check(await p.eval(`(() => {
      const line = ${el(privateShelf)}.querySelector('.personal-notice');
      const button = line.querySelector(${q(dismiss)});
      return line.textContent.includes(${q(notice)}) && button?.offsetHeight >= ${w < 1000 ? 44 : 28} && button.offsetWidth >= ${w < 1000 ? 44 : 28} &&
        line.scrollWidth <= line.clientWidth && document.body.textContent.split(${q(notice)}).length === 2 &&
        getComputedStyle(${el(privateShelf)}).borderTopWidth === '1px';
    })()`), `${tag}: existing bot access explained once under Personal`);
    const before = await rpc(p,'get_memory');
    const press = (shelf, what, entry) => p.click(`${shelf} button[aria-label="${what}: ${entry}"]`);
    const type = text => p.eval(`(() => { const t = ${el('.kept-form textarea')}; t.value = ${q(text)}; t.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    const kept = async shelf => (await rpc(p,'get_memory'))[shelf].split(sep);
    // One entry changed, deleted, taken back, added: the others stay as they are.
    await press(privateShelf, 'Edit', 'Takes piano lessons.');
    check(await p.eval(`${el('.kept-form textarea')}.value === 'Takes piano lessons.' && document.activeElement === ${el('.kept-form textarea')} && document.querySelectorAll('.kept-form').length === 1`), `${tag}: Edit opens that entry alone, ready to type`);
    await type('Takes piano lessons on Mondays.');
    await shot('memory-entry', '.kept-form');
    await p.clickText('.kept-form button', 'Save');
    await p.waitFor(`!${el('.kept-form')}`);
    check((await kept('personal')).join('|') === 'Takes piano lessons on Mondays.|Visits family on Sundays.', `${tag}: the entry is changed in its place`, await kept('personal'));
    await press(privateShelf, 'Edit', 'Takes piano lessons on Mondays.');
    await type('Visits family on Sundays.');
    await p.clickText('.kept-form button', 'Save');
    await p.waitFor(el('.kept-form [role=alert]'));
    check(await p.eval(`${el('.kept-form [role=alert]')}.textContent === 'It is there already.' && ${el('.kept-form textarea')}.value === 'Visits family on Sundays.'`), `${tag}: what can't be saved says why, and stays typed`);
    await type('Takes piano lessons.');
    await p.clickText('.kept-form button', 'Save');
    await p.waitFor(`!${el('.kept-form')}`);
    await press(privateShelf, 'Delete', 'Takes piano lessons.');
    await p.waitFor(`document.querySelectorAll(${q(privateShelf+' li')}).length === 1`);
    check((await kept('personal')).join('|') === 'Visits family on Sundays.', `${tag}: Delete forgets that one`);
    await p.clickText('.toast button', 'Undo');
    await p.waitFor(`document.querySelectorAll(${q(privateShelf+' li')}).length === 2`);
    check((await rpc(p,'get_memory')).personal === personal, `${tag}: Undo puts it back where it was`);
    // Undo outlives Settings itself: the list that is open by then has the entry again.
    await press(privateShelf, 'Delete', 'Takes piano lessons.');
    await p.waitFor(`document.querySelectorAll(${q(privateShelf+' li')}).length === 1`);
    await ui(p, 'setSettingsTab(null)');
    await p.waitFor(`!${el(privateShelf)}`);
    await ui(p, "openSettings('memory')");
    await p.waitFor(el(privateShelf));
    await p.click(`${privateShelf} .disclosure`);
    await p.clickText('.toast button', 'Undo');
    await p.waitFor(`document.querySelectorAll(${q(privateShelf+' li')}).length !== 1`, 4000).catch(() => {});
    check(await p.eval(`document.querySelectorAll(${q(privateShelf+' li')}).length === 2`) && (await rpc(p,'get_memory')).personal === personal,
      `${tag}: Undo after closing Settings and opening it again shows the entry again`);
    // (On a phone the notice lay over the first list, and one with an Undo lets no press through.)
    await p.waitFor(`!${el('.toast')}`);
    await p.click(`${common} .disclosure`);
    // Add at the foot of a phone's screen: the keyboard that opens then covers neither the box nor its buttons, also once it grows.
    await p.eval(`${el(privateShelf+' .shelf-actions')}.scrollIntoView({block:'end',behavior:'instant'})`);
    await p.clickText(`${privateShelf} .shelf-actions button`, 'Add');
    if (w < 1000) {
      const clear = () => p.eval(`(() => { const m = window.visualViewport.height; return [...document.querySelectorAll('.kept-form textarea, .kept-actions .btn')].map((e) => { const r = e.getBoundingClientRect(), t = document.elementFromPoint(r.x + r.width / 2, r.bottom - 4); return r.top >= 0 && r.bottom <= m && !!t && e.contains(t); }); })()`);
      await p.viewport(w, Math.round(h * 0.55), true, 2);
      await sleep(500);
      check((await clear()).every(Boolean), `${tag}: with the keyboard open the new entry, Cancel and Save are in sight`, await clear());
      await shot('memory-keyboard');
      await p.type('One line after the other goes in here until the box has grown by several of them, and the buttons go along with it all the way.');
      await sleep(300);
      check((await clear()).every(Boolean), `${tag}: …and stay there while the box grows`, await clear());
      await p.viewport(w, h, true, 2);
      await sleep(300);
    }
    await type('Is allergic to cashews.');
    await p.clickText('.kept-form button', 'Save');
    await p.waitFor(`document.querySelectorAll(${q(privateShelf+' li')}).length === 3 && !${el('.kept-form')}`);
    check((await kept('personal')).join('|') === 'Takes piano lessons.|Visits family on Sundays.|Is allergic to cashews.' && await p.eval(`${el(privateShelf+' .shelf-count')}.innerText === '3'`), `${tag}: Add puts a new one at the end`);
    await press(privateShelf, 'Delete', 'Is allergic to cashews.');
    await p.waitFor(`document.querySelectorAll(${q(privateShelf+' li')}).length === 2`);
    check((await rpc(p,'get_memory')).memory === before.memory && (await rpc(p,'get_memory')).user === before.user, `${tag}: the other lists are untouched`);
    await ui(p, 'toasts().forEach(t => m.dismissToast(t.id))');
    await press(common, 'Edit', 'Prefers short answers.');
    await p.clickText(`${common} .kept-form button`, 'Move to Personal');
    await p.clickText('.dialog-actions button', 'Move to Personal');
    await p.waitFor(`document.querySelectorAll(${q(privateShelf+' li')}).length === 3`);
    check(await p.eval(`${el(common+' .shelf-count')}.innerText === '1' && ${el(privateShelf+' .shelf-count')}.innerText === '3'`), `${tag}: counts reflect the move`);
    const moved = await rpc(p,'get_memory');
    check(moved.user === general.split(sep)[1] && moved.personal === personal + sep + general.split(sep)[0] && moved.memory === before.memory, `${tag}: exact entry moves to Personal and work notes are untouched`);
    const back = () => p.clickText(`${privateShelf} .kept-form button`, 'Move to shared');
    await press(privateShelf, 'Edit', 'Prefers short answers.');
    await back();
    await p.waitFor(el('.dialog-actions .btn:not([type=submit])'));
    await p.click('.dialog-actions .btn:not([type=submit])');
    check((await rpc(p,'get_memory')).personal === moved.personal, `${tag}: cancelling a move to shared leaves both shelves intact`);
    await back();
    await p.clickText('.dialog-actions button', 'Move to shared profile');
    await p.waitFor(`document.querySelectorAll(${q(common+' li')}).length === 2`);
    const shared = await rpc(p,'get_memory');
    check(shared.personal === personal && shared.user === general.split(sep).reverse().join(sep), `${tag}: confirm moves the exact entry back to the shared shelf`);
    // (At one width it lies where the question's button was: that spot takes no press for half a second.)
    await sleep(600);
    await p.click(`${privateShelf} .disclosure`);
    check(!await p.eval(el(privateShelf+' li')), `${tag}: collapsing Personal removes saved text`);
    await p.click(`${privateShelf} .disclosure`);
    check(!await p.eval(el(privateShelf+' .kept-form')) && await p.eval(`!!${el(privateShelf+' li')}`), `${tag}: reopening starts with nothing being changed`);
    check(await p.eval(`!!${el(dismiss)}`), `${tag}: notice survives moving entries`);
    if (theme === 'light') {
      await p.click(dismiss);
      check(await p.eval(`!${el(dismiss)} && getComputedStyle(${el(privateShelf)}).borderTopWidth === '1px'`), `${tag}: dismissal hides the notice and keeps the shelf divider`);
      await ui(p, 'setSettingsTab(null)');
      await p.waitFor(`!${el(privateShelf)}`);
      await ui(p, "openSettings('memory')");
      await p.waitFor(el(privateShelf));
      check(await p.eval(`!document.body.textContent.includes(${q(notice)})`), `${tag}: dismissal survives reopening Settings`);
    }
    await ui(p, 'toasts().forEach(t => m.dismissToast(t.id))');
    await ui(p, 'setSettingsTab(null)');
    await ui(p, 'openSettings()');
    await p.waitFor(el(search));
    // The search finds what is remembered, and leads to that entry.
    await find('piano');
    await p.waitFor(el(result('kept-personal-0')));
    check(await p.eval(`!${el('.settings-none')} && ${el(result('kept-personal-0'))}.textContent.includes('Takes piano lessons.')`), `${tag}: the search finds a remembered entry, and nothing says that nothing was found`);
    await shot('search-remembered');
    await p.click(result('kept-personal-0'));
    await p.waitFor(`document.activeElement?.id === 'kept-personal-0'`);
    check(await p.eval(`document.activeElement.textContent.includes('Takes piano lessons.') && ${el('.settings-head h3')}.textContent === 'Memory & skills'`), `${tag}: …and leads to it, its list open`);
    // What was forgotten there isn't found any more, and Undo brings it back to the search too.
    await press(privateShelf, 'Delete', 'Takes piano lessons.');
    await p.waitFor(`!document.querySelector('.settings-body')?.textContent.includes('Takes piano lessons.')`);
    await p.click('.settings-back');
    await p.waitFor(el(search));
    await sleep(300);
    check(await p.eval(`${el(search)}.value === 'piano' && !${el(result('kept-personal-0'))}`), `${tag}: back in the search, a deleted entry is gone`);
    await p.clickText('.toast button', 'Undo');
    await p.waitFor(el(result('kept-personal-0')), 4000).catch(() => {});
    check(await p.eval(`!!${el(result('kept-personal-0'))}?.textContent.includes('Takes piano lessons.')`), `${tag}: …and Undo has it found again`);
    await ui(p, 'setSettingsTab(null)');
    await ui(p, 'openSettings()');
    await p.waitFor(el(search));
    await find('zeqfix unmatched');
    await p.waitFor(`${el('.settings-none')}?.textContent.includes('zeqfix unmatched')`);
    await shot('search-miss');
    check(await p.eval(`${el('.settings-none')}.textContent === 'Nothing found for “zeqfix unmatched”.' && document.querySelectorAll('.settings-query button').length === 0`), `${tag}: a miss without a close match stays quiet`);
    await find('daily summary');
    await p.waitFor(el(result('notification-digest')));
    await shot('search-digest');
    await p.click(result('notification-digest'));
    await p.waitFor(`document.activeElement?.id === 'notification-digest'`);
    check(await p.eval(`${el('#notification-digest select')}?.getAttribute('aria-label') === 'How often the summary comes'`), `${tag}: supported digest result opens the single writer`);
    await ui(p, 'setSettingsTab(null)');
    await ui(p, "openSettings('safety')");
    await p.waitFor(el('.safe-presets'));
    await shot('safety', '.safe-presets');
    await p.eval(`${el('.safe-presets input[value="auto"]')}.click()`);
    const yolo = '[role="dialog"][aria-label="Turn on YOLO for new chats?"]';
    await p.waitFor(el(yolo));
    const approvalText = await p.eval(`${el(`${yolo} .dialog-text`)}?.textContent`);
    check(['works without asking you', 'runs commands', 'deletes files', 'your saved passwords', 'What would wipe the computer stays blocked.'].every(s => approvalText.includes(s)), `${tag}: the question before YOLO says what it does and what stays blocked`, approvalText);
    await shot('yolo-confirm');
    await p.click(`${yolo} .btn:not([type=submit])`);
    await ui(p, 'setSettingsTab(null)');
    await p.waitFor(`!${el('.settings-layout')}`);
    await ui(p, 'openJobEditor()');
    await p.waitFor(el('.job-editor-view .form-kind'));
    await p.clickText('.job-editor-view .form-kind button', 'AI task');
    await openMore(p);
    await p.waitFor(el('.job-editor-view #task-freedom .pick'));
    await shot('task-freedom', '.job-editor-view #task-freedom .pick');
    await p.key('Escape');
    await ui(p, `openBotEditor(${q(member)})`);
    await p.waitFor(el('#bot-chat-access'));
    await shot('bot-access', '#bot-chat-access');
    const profile = '#bot-share-profile [role=switch]';
    if (await p.eval(`${el(profile)}.ariaChecked === 'false'`)) {
      check(!await p.eval(el('#bot-knows-personal')), `${tag}: no personal grant on an unshared profile`);
      await p.eval(`${el(profile)}.click()`);
    }
    await p.waitFor(`${el('#bot-knows-personal')}?.innerText.includes('Include personal entries')`);
    await ui(p, 'setBotEditor(null)');
    await ui(p, "openSettings('memory')");
    await p.waitFor(el(privateShelf));
    check(await p.eval(`!document.body.textContent.includes(${q(notice)})`), `${tag}: notice stays gone after seeing the switch`);
    await ui(p, 'setSettingsTab(null)');
    await open(p,'ses_7d3a91e5c4b2');
    await p.waitFor(`${el('.pane.focused .pane-head')}?.textContent.includes('/healthz')`);
    if (!await p.eval(`(() => { const b = [...document.querySelectorAll('.pane.focused .model-chip, .pane.focused .model-sub')].find(e=>e.offsetParent); b?.click(); return !!b; })()`)) {
      await p.click('.pane.focused .title-menu');
      await p.waitFor(el('.tile-opts .opt-model'));
      await p.click('.tile-opts .opt-model');
    }
    await p.waitFor(el('.model-effort-note'));
    check(await p.eval(`${el('.model-effort-note')}.textContent === 'Also the starting level for new chats on this model.'`), `${tag}: the saved regular chat says effort is remembered`);
    await shot('model-effort');
    await p.key('Escape');
    const huddle = await mock('/__mock/helper-display?mode=bridge');
    await open(p,huddle.id);
    await p.waitFor(el(stop));
    await p.click(stop);
    await p.waitFor(el(confirm));
    await shot('stop-confirm');
    await p.click(`${confirm} .btn:not([type=submit])`);
    const session = await rpc(p,'mock_session',{title:'Background work'});
    await open(p,session.id);
    await rpc(p,'mock_background_jobs',{session_id:session.id,count:1});
    await rpc(p,'mock_composer',{hold_step:session.id});
    await p.waitFor(el(stop));
    await p.click(stop);
    await p.waitFor(`${el(stop)}?.ariaLabel === 'Stop 1 command'`);
    await shot('stop-notice');
    await rpc(p,'mock_background_jobs',{session_id:session.id,count:0});
    const live = await mock('/__mock/live-wall',{phase:'seed',id:'ses_int_wait',steps:1,notes:0,activity:'recall'});
    await open(p,live.id);
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.sessions[${q(live.id)}]?.loaded)`);
    await mock('/__mock/live-wall',{phase:'local_wait',waiting:true});
    await p.waitFor(`${el(now)}?.textContent === 'Waiting for the local model'`);
    check(await p.eval(`(() => {
      // The words, not the small mark before them.
      const line = ${el(now)}, words = line, range = new Range();
      range.selectNodeContents(words);
      return document.querySelectorAll(${q(now)}).length === 1 && range.getClientRects().length === 1 && words.scrollWidth <= words.clientWidth + 1 && words.getBoundingClientRect().right <= line.getBoundingClientRect().right + 1 && !!${el(stop)};
    })()`), `${tag}: wait uses one existing running line and fits on one line with Stop available`);
    await shot('model-wait');
    await mock('/__mock/live-wall',{phase:'local_wait',waiting:false});
    await p.waitFor(`!${el(now)}?.textContent.includes('Waiting for the local model')`);
    check(await p.eval(`!!${el(stop)}`), `${tag}: the wait clears before the turn finishes`);
    check(!p.errors.length, `${tag}: no page errors`, p.errors);
  } finally { await p.close(); }
}

async function legacy() {
  await mock('/__mock/reset?legacy_memory=1&legacy_notification_policy=1&legacy_settings=1');
  const p = await device();
  try {
    await p.viewport(344,882,true,2);
    await signIn(p, 'Older settings server');
    await ui(p, "openSettings('memory')");
    await p.waitFor(el('#shared-profile button'));
    await p.click('#shared-profile button');
    await p.waitFor(el('#shared-profile li'));
    await p.click('#shared-profile li button');
    check(await p.eval(`!${el(privateShelf)} && !document.body.textContent.includes(${q(notice)}) && !!${el('.kept-form')} && ![...document.querySelectorAll('.kept-form button')].some(b => /Move/.test(b.textContent))`), 'older server has its one profile as a list, without the notice and with nowhere to move an entry');
    await ui(p, 'setSettingsTab(null)');
    await ui(p, 'openSettings()');
    await p.waitFor(el(search));
    await p.eval(`${el(search)}.value = 'daily summary'; ${el(search)}.dispatchEvent(new Event('input',{bubbles:true}))`);
    await p.waitFor(`${el('.settings-none')}?.textContent.includes('Nothing found')`);
    check(await p.eval(`!${el(result('notification-digest'))}`), 'the unavailable digest is filtered out, not a dead link');
    for (const [query, id] of [['listen address', 'home-network'], ['browser login', 'browser-access'],
      ['web view quality', 'browser-picture'], ['voice retention', 'voice-recordings'], ['Piper', 'set-voice-preparation']]) {
      await p.eval(`${el(search)}.value = ${q(query)}; ${el(search)}.dispatchEvent(new Event('input',{bubbles:true}))`);
      // It says that nothing matches, or names the page that comes closest.
      await p.waitFor(`[...document.querySelectorAll('.settings-none, .settings-query-heading')].some(e => ${q([`Nothing found for “${query}”.`, `Close to “${query}”`])}.includes(e.textContent))`);
      check(await p.eval(`!${el(result(id))} && !${el('[data-setting-result]')}`), `older server hides the unavailable ${id} result`);
    }
    // It doesn't say in which order it asks the search services: the page knows its fixed one.
    await rpc(p,'save_web_search',{search:'auto',searxng_url:'https://search.example.com'});
    await rpc(p,'set_search_key',{provider:'brave',key:'synthetic'});
    await ui(p, "openSettings('web')");
    await p.waitFor(el('.search-choice [role=radio]'));
    const services = await p.eval(`({ first: document.querySelector('.search-choice [aria-checked=true] .perm-label').textContent, then: document.querySelector('#web-search-first .setting-help').textContent })`);
    check((await rpc(p,'get_web_search')).order === undefined && services.first === 'Automatic (Your SearXNG)' && services.then.includes('Brave Search, then DuckDuckGo.'), 'older server without an order: the page still names what is asked first and what after it', services);
  } finally { await p.close(); }
}

run(async () => {
  for (const [w,h] of [[344,882],[412,915],[840,920],[1440,900]]) for (const theme of ['dark','light']) await scenario(w,h,theme);
  await legacy();
  await mock('/__mock/reset');
  const p = await device();
  try {
    await signIn(p, 'Server with shelves but no migration notice');
    await ui(p, "openSettings('memory')");
    await p.waitFor(el(privateShelf));
    check(await p.eval(`!document.body.textContent.includes(${q(notice)})`), 'no notice when only the shelf is reported');
  } finally { await p.close(); }
  finish();
});
