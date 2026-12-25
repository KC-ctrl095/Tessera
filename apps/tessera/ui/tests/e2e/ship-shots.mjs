// Opt-in screenshot set. The same file runs against either checkout's own mock.
// Never draw a missing feature into a screenshot. Mark its nearest baseline state instead.
// SHIP_DEVICES=phone,fold and SHIP_VISITS=workspace,safety,chats take only those (all by default).
import fs from 'node:fs';
import path from 'node:path';
import { APP, SHOTS, check, choose, device, finish, mock, openMore, run, signIn, sleep, wsClient } from './cdp.mjs';
import { shellScript, deviceTab } from './machines-shell.mjs';
import { seedGoal } from './goal-scenes.mjs';

const devices = [ // Same CSS viewport and native pixel density as goal-shots and answer-shots.
  ['fold', 750, 832, true, 2.625], ['cover', 344, 882, true, 2.625], ['phone', 412, 915, true, 2.625],
  ['tablet', 1316, 822, true, 2.25], ['win125', 1536, 816, false, 1.25], ['desktop', 1440, 900, false, 1],
];
const pane = '.pane.focused';
const q = JSON.stringify;
const el = selector => `document.querySelector(${q(selector)})`;
const here = selector => el(`${pane} ${selector}`);
const ui = (p, code) => p.eval(`__mod('lib/ui.ts').then(m => m.${code})`);
const ws = (p, code) => p.eval(`__mod('lib/workspace.ts').then(m => m.${code})`);
const open = (p, id, split = false) => ws(p, `openSession(${q(id)}, ${split ? '{ beside: true }' : '{ pane: m.workspace.focused() }'})`);
const scroll = (p, expr, block = 'center') => p.eval(`${expr}.scrollIntoView({block:${q(block)},behavior:'instant'})`);
const move = (p, x, y) => p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });

// Actual hit areas include invisible halos. Measure the centre cross-section of each
// unobscured control. Do not count controls partly outside a scrollport as too small.
function measure() {
  const controls = 'button:not(:disabled),[role=switch],select:not(:disabled),input:not(:disabled),textarea:not(:disabled),[role=separator][tabindex]';
  const small = [], clipped = [];
  for (const b of document.querySelectorAll(controls)) {
    const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const owns = (x,y) => { const t = document.elementFromPoint(x,y); return t && (b.contains(t) || (t.closest('label')?.control === b)); };
    if (!r.width || !r.height || !owns(x,y)) continue;
    const name = b.getAttribute('aria-label') || b.dataset.tip || b.innerText?.trim().slice(0,65) || b.placeholder || b.className;
    if (b.scrollWidth > b.clientWidth + 1 && !['INPUT','TEXTAREA','SELECT'].includes(b.tagName)) clipped.push(name);
    // Skip partial rows, but retain controls whose visible box just ends at an app edge.
    if (!owns(x, r.top+2) || !owns(x, r.bottom-2) || !owns(r.left+2, y) || !owns(r.right-2, y)) continue;
    const span = (dx,dy) => {
      const reach = sign => { let n=0; while(n<44 && owns(x+sign*dx*(n+.5), y+sign*dy*(n+.5))) n++; return n; };
      return reach(-1)+reach(1);
    };
    const w = r.width >= 45 ? Math.round(r.width) : span(1,0), h = r.height >= 45 ? Math.round(r.height) : span(0,1);
    if (Math.min(w,h)<44) small.push([name,w,h]);
  }
  const overflow = [...document.querySelectorAll('.transcript,.be-form,.usage-table-wrap,.qcard,.settings-body,.job-editor-view')]
    .filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1).map(e => [e.className,e.scrollWidth-e.clientWidth]);
  const boxes = {};
  for (const selector of ['.agents-bar','.agent-name','.subagent-name','.tool-helpers .step-words','.subagent','.agents-head > svg:last-child','.helper-row .icon-btn','.qcard','.qedit .file-chip','.qtag','.activity-jump','.pane.focused .composer','.dialog-text','.tooltip','.modal','.job-editor-view input','.job-editor-view select','.field-label','.job-next-runs','.job-editor-view .form-actions','#task-freedom .segmented','.be-actions .btn-primary','.be-creds','#bot-passwords .setting-title','.be-creds .be-note','.usage-table-models tr','.usage-unpriced-line']) {
    const rects = [...document.querySelectorAll(selector)].filter(e=>e.offsetHeight).map(e=>{
      const r=e.getBoundingClientRect();
      return [r.x,r.y,r.width,r.height].map(Math.round).concat(e.innerText.slice(0,24));
    });
    if (rects.length) boxes[selector] = rects;
  }
  return { page:document.documentElement.scrollWidth-innerWidth, small, clipped, overflow, boxes };
}

async function captureDevice([name,w,h,touch,dpr]) {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device(), c = await wsClient('Review fixtures');
  const rpc = async (method, params) => { const r = await c.rpc(method, params); if (r.error) throw Error(`${method}: ${q(r.error)}`); return r.result; };
  try {
    await p.viewport(w,h,touch,dpr);
    await signIn(p,'Review device');
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
    const old = !await p.eval(`__mod('lib/store.ts').then(m => !!m.state.server.scoped_stop)`);
    const shot = photographer(p,name,old);
    const fold = name === 'fold';
    // Seed a short turn with an actual dismissed work fold, including a report that
    // arrived after the first answer and the model's substantive reply to its check.
    const answer = 'Use the west entrance. Pick up a blue pass at the desk and take the north hall.';
    const reply = 'I checked the room notes. The desk opens at eight and takes returns until noon.';
    const chat = await rpc('mock_session',{title:'Visitor route', entries:[
      {kind:'user',text:'Which entrance should visitors use?'}, {kind:'assistant',text:answer},
      {kind:'user',author:'subagent:route',text:'[Report from subagent "Room notes"]\n\nDesk hours confirmed.'},
      {kind:'user',author:'harness',text:'[Completion check] Is anything left?'}, {kind:'assistant',text:reply},
    ]});
    for (const item of await rpc('list_notification_inbox')) await rpc('cancel_notification',{id:item.id});
    await rpc('mock_inbox',{add:{kind:'message',title:'Labels ready',body:'The proof is ready.',source:'job',source_key:'label-proof'}});
    await seedGoal(p,'blocked');
    if (fold) await open(p,chat.id,true);
    else await open(p,chat.id);
    const answerRows = `[...document.querySelectorAll('${pane} .item:not([hidden]) > .msg-assistant, ${pane} .item:not([hidden]) .msg-assistant')].filter(e => e.getClientRects().length).map(e=>e.textContent)`;
    await p.waitFor(`${here('.turn-fold-head[aria-expanded=false]')} && ${answerRows}.some(x=>x.includes(${q(reply)}))`);
    check(await p.eval(`${answerRows}.some(x=>x.includes(${q(answer)}))`) === !old, `${name}: deliberate ending ${old ? 'folded away on baseline' : 'still shown'}`);
    if (fold) await p.waitFor(`document.querySelectorAll('.pane').length===2 && ${el('.dual-handle')}?.getBoundingClientRect().height > 0`);
    if (w >= 600) await p.waitFor(`${el('.topbar .notification-badge')}`);
    await shot('answer-check',here('.turn-fold-head'),{na:true});
    if (!fold) await seedGoal(p,'blocked');
    // The goal is the line of its turn in the conversation (no bar above the composer): on an unfolded phone in the other tile.
    await shot('workspace-goal',el('.pane .turn-fold-head:is(:has(> .work-mark > .plan-mark), .plan-heading)'));

    await p.eval(`__mod('components/Sidebar.tsx').then(m => m.revealSidebarTab('bots'))`);
    await shot('side-menu',`${el('.sb-tab[aria-selected=true][id$=bots]')}`);
    await ui(p,'setDrawerOpen(false)');
    await ui(p,'openSettings()');
    await shot('settings',el('.settings-layout'));
    await ui(p,'setSettingsTab(null)');

    const helper = await mock('/__mock/helper-display?mode=bridge');
    await open(p,helper.id);
    await p.waitFor(here('.agents-head'));
    await p.click(`${pane} .agents-head`);
    await shot('helpers',here('.agents-bar .helper-row[data-status=waiting]'));
    const stop = `${pane} .send-btn.stop`;
    await p.waitFor(el(stop));
    if (!touch) { const b = await p.box(stop); await move(p,b.cx,b.cy); }
    await shot('stop-tip',touch ? el(stop) : `${el('.tooltip')}?.textContent.includes('Stop')`,{hover:!touch});
    if (!old) await p.click(stop);
    const confirm = '[role=dialog][aria-label="Stop everything?"]';
    await shot('stop-confirm',old ? el(stop) : el(confirm),{na:true});
    if (!old) await p.click(confirm+' .btn-ghost');
    await rpc('update_session',{session_id:helper.children[1],archived:true});
    if (!old) await p.waitFor(`${here('.agents-sum')}?.textContent === '1 working'`);
    await shot('helpers-archived',here('.agents-bar .helper-row'),{na:true});

    // A held live turn works on both mocks. No timers can consume the queued file
    // while the reader is looking at the editor or switching theme.
    const wall = (phase, params={}) => rpc('mock_live_wall',{phase,...params});
    const live = await wall('seed',{id:'ses_ship_live',steps:4,history:3});
    await open(p,live.id);
    await p.waitFor(el(stop));
    await rpc('send',{session_id:live.id,delivery:'follow_up',content:[{type:'text',text:'Please compare the label proof with the room notes.'}],attachments:[
      {name:'proof.png',mime:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'},
      {name:'room-notes.txt',mime:'text/plain',data:'Um9vbSBub3Rlcw=='},
    ]});
    const edit = `${pane} .qcard [aria-label=Edit]`;
    await shot('queue-send',`${el(edit)} && ${here('.qcard .send-now')}`);
    await p.click(edit);
    await shot('queue-edit',old ? here('.qinput') : `${here('.qcard.editing img')}?.naturalWidth && ${here('.qcard.editing .file-chip:not(:has(img))')}`,{na:true});
    await p.key('Escape','Escape',0,27);
    await rpc('dequeue',{session_id:live.id,index:0});
    const paragraph = n => `**Part ${n}.** The blueprint and its parts list use the same drawing numbers. Check the optional upgrades separately.\n\n`;
    await wall('finish');
    const delta = params => rpc('mock_stream_delta',{session_id:live.id,...params});
    await delta({prompt:'Walk me through the parts.',text:Array.from({length:30},(_,i)=>paragraph(i+1)).join('')});
    await p.waitFor(`${here('.md.streaming')}?.textContent.includes('Part 30.')`);
    await sleep(300);
    const box = await p.box(`${pane} .transcript`);
    await p.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:box.cx,y:box.cy,deltaX:0,deltaY:-650});
    // While text streams the way back is the arrow over it; "Live" in the status line while it works.
    await p.waitFor(here(':is(.activity-jump, .jump-latest)'));
    await delta({text:paragraph(31)});
    await shot('stream-reading',`${here(':is(.activity-jump, .jump-latest)')} && ${here('.md.streaming')}?.textContent.includes('Part 31.')`);
    await delta({finish:true});

    // Seven synthetic names exercise the long-list default (folded) on the new UI.
    for (const label of ['Catalog','Display','Events','Inventory','Labels','Proofs','Schedule']) {
      await rpc('save_secret',{name:`DEMO_${label.toUpperCase()}`,kind:'token',description:`${label} desk`,fields:{value:'review-fixture'}});
    }
    await ui(p,"openBotEditor('bot_forge1')");
    await p.waitFor(el('.be-creds'));
    const keys = el(old ? '.be-creds .be-h' : '#bot-passwords');
    await scroll(p,keys);
    await shot('bot-keys-folded',old ? keys : el('.be-creds [aria-expanded=false]'),{na:true});
    if (!old) await p.click('#bot-passwords');
    await scroll(p,keys,'start');
    await shot('bot-keys-open',el('.be-creds .be-cred-count'));
    const memory = '[aria-label="Separate memory"]';
    await scroll(p,el(memory));
    await shot('bot-memory',el(memory));
    await ui(p,'setBotEditor(null)');

    for (const fast of [false,true]) await mock('/__mock/usage-row',{ts:Date.now()-60000,provider:'openai-codex',model:'gpt-6.2-astra',input:500000,output:50000,fast});
    await ui(p,"openSettings('usage')");
    const rate = old ? `[...document.querySelectorAll('.usage-model-name')].find(e=>/astra/i.test(e.innerText))` : el('.usage-model-fast');
    await p.waitFor(rate);
    await scroll(p,`${rate}.closest('tr')`);
    await shot('usage-fast',old ? rate : `${rate}.closest('tr').querySelector('.usage-model-rate')`,{na:true});
    await ui(p,'setSettingsTab(null)');

    const job = await rpc('save_job',{job:{id:'',name:'Inbox alert',schedule:'*/5 * * * *',prompt:'Run `./check-inbox` and notify if it prints something.',cwd:'/home/demo/projects',enabled:true,permission:'default'}});
    await ui(p,`openJobEditor(${q(job)})`);
    const editor = '.job-editor-view';
    await p.waitFor(el(editor+' textarea'));
    await shot('task-prompt',el(editor+' textarea'));
    if (!old) await openMore(p);
    if (!old) await p.clickText(editor+' button','Review command');
    const textArea = el(editor+' textarea');
    await scroll(p,textArea);
    await shot('task-command',old ? textArea : `${textArea}?.value==='./check-inbox'`,{na:true});
    if (!old) await choose(p,'When it prints something','Start a chat with it');
    const field = `[...document.querySelectorAll('${editor} .field')].find(e=>e.querySelector('.field-label')?.textContent==='Model')`;
    await p.waitFor(field);
    await scroll(p,field);
    await shot('task-model',field,{na:true});
    await ui(p,'setJobEditor(null)');

    const board = await rpc('create_board',{session_id:chat.id,title:'Room notes',content:{type:'url',url:'https://example.test/report'},placed:true});
    await ws(p,`openBoard(${q(board.id)},{pane:m.workspace.focused()})`);
    await shot('web-rest',here('.wv-canvas.shown'));
    await p.click(`${pane} [aria-label="Web view options"]`);
    await shot('web-controls',el('.menu-pop .menu-item'));
    check(!p.errors.length,`${name}: review has no browser exceptions`,p.errors);
    return old;
  } finally { c.close(); await p.close(); }
}

function photographer(p,name,old,extended = false) {
  return async (scene, expr, { na = false, hover = false } = {}) => {
    await p.waitFor(expr);
    if (!hover) await move(p,1,1);
    for (const theme of ['dark','light']) {
      await p.theme(theme);
      await p.eval('document.fonts.ready.then(() => true)');
      // p.theme already gives the app 60 ms. Allow the 220 ms mobile entrance
      // and compositor on the first shot, just the theme change on the second.
      await sleep(extended ? (theme === 'dark' ? 195 : 115) : 300);
      await p.waitFor(expr);
      const file = `${scene}-${name}-${theme}${old && na ? '-before-na' : ''}.png`;
      await p.shot(path.join(SHOTS,file));
      const layout = await p.eval(`(${measure})()`);
      fs.appendFileSync(path.join(SHOTS,'layout.jsonl'), JSON.stringify({file,...layout})+'\n');
    }
  };
}

const sid = 'ses_7d3a91e5c4b2';
const menu = '.menu-pop .menu-item';
const has = (selector, text) => `${el(selector)}?.innerText.includes(${q(text)})`;
const visible = selector => `[...document.querySelectorAll(${q(selector)})].find(e => e.getClientRects().length)`;
const input = (p, selector, text) => p.eval(`(() => { const e = ${el(selector)}; e.value = ${q(text)}; e.dispatchEvent(new Event('input',{bubbles:true})); })()`);
const escape = p => p.key('Escape','Escape',0,27);
const sidebar = (p,tab) => p.eval(`__mod('components/Sidebar.tsx').then(m => m.revealSidebarTab(${q(tab)}))`);
const closeSettings = p => ui(p,'setSettingsTab(null)');

// Start each visit on the main Settings list. Select actual rows, not hidden
// phone panes. Deep links are for aliases and native-only subpages.
async function settings(p,tab) {
  await closeSettings(p);
  await p.waitFor(`!${el('.settings-layout')}`);
  await ui(p,'openSettings()');
  await p.waitFor(el('.settings-search input'));
  if (tab) await p.eval(`${el(`.settings-tab[data-tab="${tab}"]`)}.click()`);
}

// Don't rely on a mounted but scrolled-away control to identify an image.
// Wait for lazy views before scrolling, then verify the landmark in BOTH themes.
function scenes(p,name,old) {
  const take = photographer(p,name,old,true);
  return async (scene,selector,{ ready = 'true', align, na = false } = {}) => {
    console.log('  scene',name,scene);
    const marker = el(selector);
    await p.waitFor(`${marker} && (${ready}) && !${el('.toast-msg')}`);
    if (align) {
      await sleep(80); // let the initial layout and Settings scroll settle
      // Polling rows (voice) can briefly unmount during a status refresh.
      await p.waitFor(`(() => { const e = ${marker}; e?.scrollIntoView({block:${q(align)},behavior:'instant'}); return !!e; })()`);
    }
    await take(scene,`(() => {
      const e = ${marker}, b = e?.getBoundingClientRect();
      return b?.width && b.height && b.left < innerWidth && b.right > 0 && b.top < innerHeight && b.bottom > 0
        && !${el('.toast-msg')} && (${ready});
    })()`,{na});
  };
}

async function safety({p,rpc,shot}) {
  await rpc('save_secret',{name:'EXAMPLE_LOGIN',kind:'login',description:'Example login',fields:{username:'fixture',password:'fixture-only'},hosts:['example.test'],ask:true});
  await rpc('set_terminal_settings',{settings:{access:'sandboxed',idle_minutes:30}});
  await rpc('set_security',{secret_saving:'ask'});
  await settings(p);
  const search = '.settings-search input';
  await input(p,search,'passwords');
  await shot('search-hit',search,{ready:has('.settings-tabs','Passwords & keys')});
  await input(p,search,'zeqfix unmatched');
  await shot('search-miss','.settings-none',{ready:has('.settings-none','zeqfix unmatched')});
  await input(p,search,'');
  await p.click('.settings-tab[data-tab=safety]');
  await shot('safety','.sec .perm-card.yolo',{ready:el('.sec-list')});
  await p.eval(`${el('.sec .perm-card.yolo')}.click()`);
  await shot('safety-confirm','.dialog-text',{ready:el('[role=dialog][aria-label*="YOLO"]')});
  await p.click('.dialog-actions .btn:not([type=submit])');
  await p.click('.sec-safety .advanced-block .disclosure');
  await shot('safety-more','.sec-safety .advanced-block .disclosure[aria-expanded=true]',{align:'start'});
  await p.clickText('.sec-list .page-row','What commands can reach');
  await shot('commands','#sec-sandbox .perm-card');
  await shot('server-terminal','.term-settings',{align:'start'});
  await settings(p,'safety');
  await p.waitFor(el('.sec-list .page-row'));
  await p.clickText('.sec-list .page-row','Passwords & keys');
  const login = '.secret-item[data-name=EXAMPLE_LOGIN]';
  await shot('passwords','.cred-machines',{ready:el(login)});
  await p.click(`${login} [aria-label="Edit Example login"]`);
  await shot('login-open',`${login} .secret-editor`,{align:'start',ready:el(`${login} .cred-saved`)});
  await p.clickText(`${login} button`,'Cancel');
  await p.click('.cred-add');
  await p.waitFor(el(menu));
  await p.clickText(menu,'Login');
  await shot('add-login','.secret-card',{align:'start',ready:el('.secret-card form')});
  await closeSettings(p);
}

async function decisions({p,rpc,shot,old}) {
  const request = async (title,text) => {
    const chat = await rpc('create_session',{title});
    await rpc('update_session',{session_id:chat.id,permission:'ask'});
    await open(p,chat.id);
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.sessions[${q(chat.id)}]?.loaded)`);
    await rpc('send',{session_id:chat.id,content:[{type:'text',text}]});
  };
  await rpc('set_security',{secret_saving:'ask'});
  await request('Example approval','delete the build cache please');
  await p.waitFor(el('.approval-actions'),15000);
  await shot('approval','.approval-actions');
  await p.click('.approval button[aria-expanded=false]');
  if (old) await p.click('.approval .tool-audit summary');
  await shot('approval-details',old ? '.approval .tool-audit[open] .tool-pre' : '.approval .need-more .need-exact',{align:'center'});
  await p.click('.approval [data-answer="deny"]');
  await request('Example saved key','Use my OpenAI key sk-proj-' + 'Ab3Cd5Ef7Gh9Ij1Kl3Mn5Op7Qr9St in this chat');
  await p.waitFor(el('.secret-ask-title'),15000);
  await shot('password-choice','.secret-ask-title',{align:'center'});
}

async function alerts({p,rpc,shot,old}) {
  for (const item of await rpc('list_notification_inbox')) await rpc('cancel_notification',{id:item.id});
  await settings(p,'notifications');
  await shot('notifications','.settings-main .settings-body',{ready:el(old ? '[aria-label="Phone alert preset"]' : '#notification-policy select')});
  if (!old) await p.clickText('.ux-alert-settings .disclosure','More');
  await shot('notification-schedule',old ? '[aria-label="Digest preset"]' : '#notification-digest',{align:'center'});
  await closeSettings(p);
  const inbox = () => p.eval(`__mod('components/NotificationBell.tsx').then(m => m.openInbox())`);
  await inbox();
  await shot('inbox-empty','.inbox-empty',{ready:has('.inbox-empty','Nothing yet')});
  await p.click('.notification-inbox .modal-close');
  const add = item => rpc('mock_inbox',{add:{kind:'message',from:'Monitor',source:'bot',source_key:'bot_alert',...item}});
  await add({title:'Labels printed',body:'The first set is ready to pick up.'});
  await add({title:'Weekly summary',kind:'reminder',delay:86400,source:'job',source_key:'job_alert'});
  const item = await add({title:'Check completed',body:'The report is ready to read.'});
  await inbox();
  const why = `[data-notification="${item.id}"] .inbox-more`;
  await shot('inbox-items',why,{ready:has('.inbox-list','Weekly summary')});
  await p.click(why);
  await shot('inbox-why','.menu-pop');
}

async function computers({p,rpc,shot,old}) {
  // As in devices.mjs: app + terminal on one computer, the terminal is its
  // machine. Keep the mock's own activity log when re-keying the machine.
  const machines = await rpc('list_machines');
  const t = Date.now(), key = 'a1'.repeat(16);
  await rpc('mock_devices',{add:[
    {id:'dev_review_app',name:'Studio',client:'app',host:'Studio',key,created_at:t-86400000,last_seen:t-60000},
    {id:'dev_review_term',name:'Terminal on Studio',client:'terminal',host:'Studio',key,created_at:t-72000000,last_seen:t-60000},
  ],machines:machines.map(m => m.id === 'dev_desktop' ? {...m,id:'dev_review_term',name:'Studio'} : m)});
  await settings(p,'devices');
  const desktop = '.dev-item[data-entry=dev_review_app]';
  await shot('devices',desktop,{ready:el(desktop+' .dev-mbadge')});
  await p.click(desktop+' .dev-row');
  await shot('remote-computer',desktop+'.open',{align:'start',ready:el('.dev-machine')});
  await p.click(desktop+' .dev-row');
  const add = async label => {
    await p.click('.dev-add-btn');
    await p.waitFor(el(menu));
    await p.clickText(menu,label);
  };
  await p.click('.dev-add-btn');
  await shot('device-menu',menu);
  await p.clickText(menu,old ? 'Pair a device' : 'Connect an app');
  // These codes and QR links are generated by this throwaway mock only.
  await shot('pair-app','.dev-add',{align:'start',ready:el('.dev-add .code-big')});
  await p.click('.dev-add-head button');
  await add(old ? 'Add a voice device' : 'Connect voice to one chat');
  await p.waitFor(el('.dev-voice-select option:not([value=""])'));
  await p.eval(`(() => { const s = ${el('.dev-voice-select')}; s.value=${q(sid)}; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await shot('pair-voice','.dev-add',{align:'start',ready:el('.dev-voice-select')});
  await p.click('.dev-voice-add .btn-primary');
  await shot('voice-code','.dev-add',{align:'start',ready:el('.dev-add .code-big')});
  await p.click('.dev-add-head button');
  await add(old ? 'Add a machine' : 'Let agents use a computer');
  await shot('add-computer','.dev-add',{align:'start',ready:el('.dev-enable-cmd code')});
  await p.click('.dev-add-head button');
  await p.clickText('.settings-body .page-row','Activity');
  await shot('activity','.act-row');
}

// The shared machine-shell mock transports RPCs to this run's mock only.
// Supply the shell capabilities exercised by setup, updates and ux-media
// without starting an installer, native server, audio, or an update download.
async function native(p,kind) {
  const first = kind === 'first';
  const {token} = first ? {} : await mock('/api/pair',{code:'123456',device_name:'Review app'});
  if (!first && !token) throw Error('Mock shell pairing failed');
  await p.send('Emulation.setUserAgentOverride',{userAgent:kind === 'android'
    ? 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36'
    : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36'});
  await p.send('Page.addScriptToEvaluateOnNewDocument',{source:shellScript(token)+`;(() => {
    const shell = window.__TAURI_INTERNALS__, invoke = shell.invoke.bind(shell);
    shell.invoke = async (cmd,args) => {
      if (${first} && cmd === 'servers_get') return {servers:[],active:null};
      if (cmd === 'local_server_detect') return {available:true,running:false,url:null,saved:false};
      if (cmd === 'voice_status') return {listen:true,speak:true};
      if (cmd === 'assistant_take_pending') return {pending:false,listen:false};
      if (cmd === 'notifications_get') return {enabled:true,permission:'denied',quiet:false,quietFrom:'22:00',quietTo:'07:00',keepAlive:'while_busy',keepAliveAvailable:true};
      if (['assistant_watch','notifications_seen','notifications_take_opened'].includes(cmd)) return null;
      return invoke(cmd,args);
    };
  })()`});
  await p.goto(APP,150);
  await p.waitFor(el(first ? '.setup-start .setup-choice' : '.workspace'),15000);
}

async function desktopShell({p,rpc,shot}) {
  await native(p,'desktop');
  await p.eval(`Object.assign(window.__node,{enabled:true,running:true,connected:true,paired:true,preset:'work_in_folders',startup_changes:2,
    scope:{folders:[{path:'/home/me/code',write:true}],commands:true,ask:'chat',webviews:true,timeout_secs:300}})`);
  await ui(p,"openSettings('thiscomputer')");
  await shot('this-computer','.mach-access',{align:'start'});
  await shot('computer-asking','.mach-ask',{align:'center'});
  await deviceTab(p, "more");
  await p.click('.mach-startup .disclosure');
  await shot('computer-recovery','.mach-startup',{align:'start',ready:el('.mach-startup-list')});
  await ui(p,"openSettings('activity')");
  await p.waitFor(el('.mach-log .disclosure'));
  await p.click('.mach-log .disclosure');
  await shot('computer-history','.mach-log',{align:'start',ready:el('.mach-log-row')});
  await settings(p,'updates');
  await shot('updates','.update-card',{align:'start',ready:el('.update-check'),na:true});
  await settings(p,'connection');
  await shot('connection-app','.server-card',{ready:el('.remote-status')});
}

async function firstRun({p,shot,old}) {
  await native(p,'first');
  await shot('first-run',old ? '.setup-start .setup-choice' : '.setup-start .onb-body');
  await p.clickText(old ? '.setup-start .setup-choice' : '.setup-elsewhere',old ? 'On another computer' : 'Connect to an existing server');
  await shot('first-connect','.onb-body');
}

async function setup({p,rpc,shot,old}) {
  await rpc('set_remote_access',{urls:[],headers:{}});
  await p.goto(APP);
  await shot('sign-in','.code-input');
  await signIn(p,'Review device');
  await shot('setup-later','.setup-later',{ready:has('.setup-wizard',old ? 'Finish later' : 'Not now')});
  await p.click('.setup-later');
  await p.waitFor(`!${el('.setup-wizard')}`);
  await settings(p,'help');
  await shot('help','.help-guides',{ready:el('.help-guides'),na:true});
  if (!old) await p.click('.start-legal summary');
  await shot('legal','.help-legal',{align:'center'});
  await settings(p,'connection');
  await shot('connection','.settings-body',{ready:el('.remote-status')});
  await shot('remote-off','.remote-status',{align:'start'});
  await shot('browser-access','.web-access',{align:'center'});
  await closeSettings(p);
  await rpc('mock_tunnel',{hostname:'tessera.example.com',connected:true});
  await rpc('set_server_bind',{bind:'0.0.0.0:7878'});
  await settings(p,'connection');
  await shot('network-pending','.lan-toggle',{align:'center',ready:old ? has('.lan-toggle','restart') : el('#home-network [aria-checked=true]')});
  await shot('remote-on','.remote-status.on',{align:'center'});
}

// Voice polls every 1.5 s. While photographing this static mock fixture,
// defer the next poll so Suspense can't replace the scrolled page between
// the visibility check and captureScreenshot. Keep the real initial fetch.
async function webSettings(p) {
  await p.eval(`window.shotsInterval = window.setInterval;
    window.setInterval = (fn,ms,...args) => window.shotsInterval(fn,ms===1500 ? 60000 : ms,...args)`);
  try {
    await settings(p,'web');
    await p.waitFor(el('#set-voice form'));
  } finally {
    await p.eval('window.setInterval = window.shotsInterval; delete window.shotsInterval');
  }
}

async function android({p,shot,old}) {
  await native(p,'android');
  await settings(p,'notifications');
  await shot('android-notifications','.settings-body',{ready:el(old ? '.keep-choices' : '#device-notifications select')});
  await webSettings(p);
  if (!old) await p.eval(`${el('#set-voice .disclosure')}.click()`);
  await shot('phone-assistant','#set-phone-assistant',{align:'start',ready:el('#set-phone-assistant select')});
}

async function media({p,shot,old,rpc}) {
  await rpc('save_web_search',{search:'searxng',searxng_url:'https://search.example.com'});
  await rpc('set_search_key',{provider:'brave',key:'mock-brave'});
  await rpc('set_search_key',{provider:'tavily',key:'mock-tavily'});
  await rpc('mock_browser_memory',{ram:1073741824});
  await rpc('mock_voice',{preparation:'getting_ready',openrouter_key:true});
  await webSettings(p);
  await shot('web-search','.search-choice',{ready:el('#set-voice form')});
  await p.clickText('.settings-body .disclosure','Search service keys');
  await shot('search-keys','.search-keys-card',{align:'start',ready:el('.search-key')});
  await shot('web-views',old ? '[aria-label="Allowed private sites"]' : '#server-web-browser',{align:'center'});
  await shot('voice','#set-voice',{align:'start'});
  if (!old) await p.eval(`${el('#set-voice .disclosure')}.click()`);
  const route = '#set-voice [aria-label="Where speech is handled"]';
  await shot('voice-route',route,{align:'center'});
  const prep = '#set-voice-preparation';
  if (!old) {
    await p.waitFor(has(prep,'62 of 147 MB'));
    await p.eval(`${el(prep+' .setting-disclose')}.click()`);
  }
  await shot('voice-preparation',old ? route : prep,{align:'center',na:true,ready:old ? 'true' : has(prep,'Check now')});
  await closeSettings(p);
  await p.eval(`window.SpeechRecognition = class { start() { throw Error('No external speech in review'); } };
    navigator.mediaDevices.getUserMedia = async () => { throw Error('No microphone in review'); }`);
  const mic = `${pane} [aria-label="Voice input"]`;
  if (!old) await p.click(mic);
  await shot('voice-wait',old ? mic : '.voice-status',{ready:old ? 'true' : has('.voice-status','Getting voice ready'),na:true});
  if (!old) await escape(p);
  await rpc('mock_voice',{preparation:'ready'});
  // Same offline recognizer as launch-visual. No capture device or service.
  await p.eval(`window.SpeechRecognition = class {
    static async available() { return 'available'; }
    start() { if (!this.processLocally) throw Error('Offline only'); }
    stop() { this.onend?.(); } abort() {}
  }`);
  await p.click(mic);
  await shot('voice-status','.voice-status[data-phase=listening]');
  await escape(p);
  const cfg = await rpc('get_voice');
  await rpc('save_voice',{config:{...cfg,engine:'off'}});
  await sleep(300);
  // Voice off offers no conversation: the microphone asks which voice to use.
  await p.waitFor(`!document.querySelector('${pane} [aria-label="Start voice conversation"]')`);
  await p.click(mic);
  await shot('voice-choice','.voice-choice');
}

async function tasks({p,rpc,shot,old}) {
  const task = {id:'',name:'Morning reading',schedule:'30 8 * * 1-5',prompt:'Summarize the reading list.',cwd:'/home/user/projects',enabled:true,permission:'ask'};
  const saved = await rpc('save_job',{job:{...task,until:Date.now()+10*86400000,max_runs:2}});
  await rpc('save_job',{job:{...task,name:'Label proof',enabled:false,max_runs:1,schedule:'@every 1h'}});
  await rpc('save_job',{job:{...task,name:'Desk briefing',bot_id:'bot_forge1'}});
  await sidebar(p,'jobs');
  const paused = `[...document.querySelectorAll('.sidebar .srow')].find(e=>e.querySelector('.srow-title')?.textContent==='Label proof' && e.offsetWidth)`;
  await shot('task-sidebar','.sb-more[aria-selected=true], .sb-tab[aria-selected=true][id$=jobs]',{ready:paused});
  await p.eval(`${paused}.querySelector('.srow-more').click()`);
  await shot('task-menu',menu,{ready:has('.menu-pop','Run now')});
  if (!old) await p.clickText(menu,'Run now');
  await shot('task-run-confirm',old ? menu : '.dialog-text',{na:true});
  await escape(p);
  await ui(p,'setDrawerOpen(false)');
  await ui(p,`openJobEditor(${q(saved)})`);
  if (!old) await openMore(p);
  await shot('task-limits',old ? '.job-editor-view .job-limits' : '#task-limits',{align:'center'});
  await shot('task-freedom',old ? '.job-editor-view [aria-label="How much freedom"]' : '#task-freedom',{align:'center'});
  await ui(p,'setJobEditor(null)');
  await ui(p,"openBotEditor('bot_forge1')");
  await p.waitFor(el('.be-form'));
  if (!old) await p.eval(`${el('#bot-tasks')}.click()`);
  const list = old ? '.be-duties' : '.bot-tasks';
  await shot('task-list',list,{align:'start',ready:has(list,'Desk briefing')});
}

async function bots({p,shot,old}) {
  const bot = code => p.eval(`__mod('components/BotEditor.tsx').then(m=>m.${code})`);
  await settings(p);
  await input(p,'.settings-search input',old ? 'bots' : 'bot access');
  if (old) {
    await p.click('.settings-tab[data-tab=bots]');
  } else {
    const result = '[data-setting-result="bot-chat-access"]';
    await p.waitFor(el(result));
    await p.eval(`${el(result)}.click()`);
  }
  await shot('bot-picker',old ? '.sb-tab[aria-selected=true][id$=bots]' : '.settings-target-panel',{na:true});
  await closeSettings(p);
  await ui(p,'setDrawerOpen(false)');
  await bot("openBotProfile('bot_forge1')");
  await shot('bot-profile','.bp',{ready:has('.bp','Forge')});
  await ui(p,'setBotEditor(null)');
  await ui(p,"openBotEditor('bot_forge1')");
  await shot('bot-edit','.be-form');
  const access = old ? '[aria-label="Separate memory"]' : '#bot-chat-access';
  await shot('bot-chat-access',access,{align:'center',na:true});
  if (!old) await p.eval(`${el('#bot-knowledge')}.click()`);
  await shot('bot-knowledge','.be-form .kn',{align:'center'});
  if (!old) await p.eval(`${el('#bot-tools')}.click()`);
  await shot('bot-tools','.be-form .tool-presets',{align:'center'});
  if (!old) await p.eval(`${el('[data-bot-section=working] > .bot-fold-toggle')}.click()`);
  await shot('bot-folder',old ? '.be-form input.mono.grow' : '#bot-starting-folder',{align:'center'});
  await ui(p,'setBotEditor(null)');
  await bot("openBotTemplate('assistant')");
  await shot('bot-template','.tpl-duty',{align:'center'});
  await ui(p,'setBotEditor(null)');
  await ui(p,"openChannelEditor(['bot_forge1'])");
  await shot('channel-editor','.channel-editor .modal-body',{ready:has('.channel-editor','Forge')});
}

async function knowledge({p,rpc,shot,old}) {
  const shared = 'Prefers short answers.\n§\nUses metric units.';
  const personal = 'Takes piano lessons.\n§\nVisits family on Sundays.';
  await rpc('set_memory',{target:'user',content:old ? shared+'\n§\n'+personal : shared});
  if (!old) await rpc('set_memory',{target:'personal',content:personal});
  await settings(p,'memory');
  const shelf = '.profile-shelf[data-shelf=personal]';
  const about = '.mem-text[aria-label="About you"]';
  await shot('memory',old ? about : '.kept-lists',{ready:old ? `${el(about)}?.value.includes('piano')` : el(`${shelf} .disclosure`),na:true});
  if (!old) {
    await p.click(`${shelf} .disclosure`);
    await p.waitFor(has(shelf,'piano'));
    await p.clickText(`${shelf} button`,'Edit as text');
  }
  await shot('memory-edit',old ? about : '.ux-know-editor textarea',{align:'center',na:true});
  if (!old) {
    await settings(p,'memory');
    await p.waitFor(el('#set-skills'));
    await p.eval(`${el('#set-skills')}.click()`);
  }
  await shot('skills','#set-skills',{align:'start',ready:el('.skill-list')});
  const skill = '.skill[data-skill="rust-release"]';
  await p.click(`${skill} .setting-disclose`);
  await shot('skill-details',skill,{align:'start',ready:el(`${skill} .skill-steps`)});
}

async function notes({p,rpc,shot,old}) {
  const n = await rpc('save_note',{title:'Field notes',content:'# Trail\n\nPack some water.\n',session_id:sid});
  await rpc('set_note_agents',{id:n.id,keep_from_agents:true});
  await sidebar(p,'notes');
  const row = `.nrow[data-note="${n.id}"]`;
  await p.waitFor(el(row));
  await p.eval(`${el(row+' .srow-more')}.click()`);
  await shot('note-library-menu',menu,{ready:has('.menu-pop','Archive')});
  await escape(p);
  await ui(p,'setDrawerOpen(false)');
  await p.eval(`__mod('lib/notes.ts').then(m=>m.openNote(${q(n.id)}))`);
  const title = `${pane} .note-title`;
  await p.waitFor(`${el(title)}?.value==='Field notes'`);
  await p.click(`${pane} [aria-label="Note options"]`);
  await shot('note-menu',menu,{ready:has('.menu-pop','Version history')});
  if (!old) {
    await p.clickText(menu,'Who can read this note?');
    await p.waitFor(el('.ux-know-access .setting-disclose'));
    await p.click('.ux-know-access .setting-disclose');
  }
  await shot('note-access',old ? menu : '.ux-know-access [role=switch]',{na:true});
  if (old) await escape(p);
  else await p.click(`${pane} .np-bar button`);
  const image = await p.eval(`(() => {
    const c=document.createElement('canvas'); c.width=260; c.height=100;
    const g=c.getContext('2d'); g.fillStyle='#396e7a'; g.fillRect(0,0,260,100);
    g.fillStyle='white'; g.font='20px sans-serif'; g.fillText('Trail map',22,50);
    return c.toDataURL().split(',')[1];
  })()`);
  const pic = await rpc('put_note_asset',{mime:'image/png',data:image});
  const latest = await rpc('get_note',{id:n.id});
  const illustrated = await rpc('save_note',{id:n.id,title:n.title,content:`${latest.content}\n![Trail map](assets/${pic.name})`,base_version:latest.version});
  const picture = `${pane} .cm-pic img`;
  await p.waitFor(`${el(picture)}?.naturalWidth===260`);
  await p.click(picture);
  await shot('picture-menu',menu);
  await escape(p);
  await input(p,title,'Field notes (mine)');
  await rpc('save_note',{id:n.id,title:'Field notes (peer)',content:illustrated.content,base_version:illustrated.version});
  await shot('note-conflict',`${pane} .note-bar.warn`);
}

async function files({p,rpc,shot}) {
  const file = await rpc('mock_share',{session_id:sid,name:'Field guide.md',text:'# Field guide\n\nA copy for the project.\n'});
  await open(p,sid);
  const card = `.shared-file[data-file="${file.id}"]`;
  await p.waitFor(el(card+' .shared-file-more'));
  await p.click(card+' .shared-file-more');
  await shot('file-card-menu',menu);
  await escape(p);
  await p.click(card+' .shared-file-main');
  await p.waitFor(here('.file-md'));
  await p.click(`${pane} [aria-label="File options"]`);
  await shot('file-tile-menu',menu);
}

async function models({p,rpc,shot,old}) {
  const provider = 'openai-codex';
  await rpc('complete_oauth',{provider,input:'fixture-code'});
  await rpc('mock_model_inventory',{provider,models:[{id:'gpt-6.2-astra'}],expire:true});
  await rpc('mock_plan_limits',{provider,limits:[{window:'weekly',label:'Weekly limit',used_percent:33,resets_at:Date.now()+3600000,updated_at:Date.now()}]});
  await p.eval(`__mod('lib/store.ts').then(m=>m.refreshProviders(true))`);
  await settings(p,'models');
  const account = `[...document.querySelectorAll('.provider')].find(e=>e.querySelector('.provider-name')?.textContent.includes('ChatGPT'))`;
  await shot('models','.models-connected',{ready:account});
  await scroll(p,account);
  await shot('accounts-in','.settings-body',{ready:`${account} && !${account}.innerText.includes('Sign in')`});
  await p.eval(`${account}.querySelector('.provider-actions button[aria-expanded]').click()`);
  await p.waitFor(el('.model-list li'));
  if (!old) {
    await p.waitFor(el('.model-facts summary'));
    await p.eval(`${el('.model-facts summary')}.click()`);
  }
  await shot('model-price',old ? '.model-list li' : '.model-facts[open]',{align:'center',na:true});
  if (!old) await p.clickText('.ux-model-settings .disclosure','Starting thinking levels');
  await shot('model-effort',old ? '.model-list li' : '#remembered-thinking',{align:'center',na:true});
  await settings(p,'usage');
  await shot('usage','.usage',{ready:el('.usage-model-name')});
  await p.clickText('.usage-pricing button','Subscription');
  const meter = '.usage-sub [role=meter]';
  await p.waitFor(el(meter));
  await scroll(p,`${el(meter)}.closest('.usage-sub')`);
  await shot('plan-limits',meter,{ready:has('.usage-subs','33%')});
  await closeSettings(p);
  await rpc('logout',{provider});
  await p.eval(`__mod('lib/store.ts').then(m=>m.refreshProviders(true))`);
  await settings(p,'models');
  await p.waitFor(account);
  await scroll(p,account);
  await shot('accounts-out','.settings-body',{ready:`${account}.innerText.includes('Sign in')`});
}

const opts = '.tile-opts:not(.tile-opts-loading)';
async function options(p) {
  await p.eval(`${visible(`${pane} .opts-btn, ${pane} .title-menu`)}.click()`);
  await p.waitFor(el(opts));
}
async function chats({p,rpc,shot,old}) {
  await open(p,sid);
  await p.waitFor(here('.msg-user'));
  await options(p);
  await shot('tile-idle',opts);
  if (!old) await p.click(`${opts} [data-page="settings"]`);
  await shot('tile-more',old ? `${opts} .opt-more-body` : opts,{align:'start',na:true});
  await escape(p);
  const model = visible(`${pane} .model-chip, ${pane} .model-sub`);
  if (await p.eval(`!!${model}`)) await p.eval(`${model}.click()`);
  else {
    await options(p);
    await p.click(`${opts} .opt-model`);
  }
  await shot('model-menu','.pop-model .model-menu',{ready:el('.model-item.selected')});
  await shot('model-catalog','.model-menu .model-group');
  await escape(p);
  const live = await rpc('mock_live_wall',{phase:'seed',id:'ses_ship_options',steps:4,history:3});
  await open(p,live.id);
  await p.waitFor(here('.send-btn.stop'));
  await options(p);
  await shot('tile-running',opts,{ready:here('.send-btn.stop')});
  await escape(p);
  await rpc('mock_live_wall',{phase:'finish'});
  const room = await rpc('mock_session',{title:'Garden group',kind:'channel',members:['bot_nova']});
  await open(p,room.id);
  await p.waitFor(here('.head-members'));
  await p.click(`${pane} .head-members`);
  await shot('channel-members','.menu-pop');
  await escape(p);
  const waiting = await mock('/__mock/live-wall',{phase:'seed',id:'ses_ship_wait',steps:1,notes:0,activity:'recall'});
  await open(p,waiting.id);
  await p.waitFor(here('.send-btn.stop'));
  if (!old) await mock('/__mock/live-wall',{phase:'local_wait',waiting:true});
  await shot('model-wait',old ? `${pane} .send-btn.stop` : `${pane} .turn-fold-now`,{
    ready:old ? 'true' : has(`${pane} .turn-fold-now`,'Waiting for the local model'),na:true,
  });
}

const composer = `${pane} .composer`;
async function compose(p,text) {
  await p.eval(`${el(composer+' textarea')}.focus()`);
  await p.type(text);
}
async function privateChat({p,shot}) {
  await p.eval(`(async () => { const more = ${visible('.tb-new-more')}; if (more) more.click(); else (await __mod('components/NewMenu.tsx')).openNewMenu(${visible('.pane.focused .head-new')}); })()`);
  await shot('new-chat',menu,{ready:has('.menu-pop','Private chat')});
  await p.clickText(menu,'Private chat');
  await shot('private-empty',`${pane} .private-hero`);
  await compose(p,'A private question');
  await p.click(`${composer} [aria-label="Send"]`);
  await p.waitFor(`!${here('.send-btn.stop')} && ${here('.msg-assistant')}`,15000);
  await shot('private-active',`${pane} .msg-user`,{ready:here('.msg-assistant')});
  await options(p);
  await shot('private-options',opts,{ready:has(opts,'Close & delete')});
  await p.clickText(`${opts} .act-btn`,'Close & delete');
  await shot('private-close','.dialog-text');
}
async function rewind({p,shot}) {
  await open(p,sid);
  await p.waitFor(here('.msg-user'));
  await compose(p,'/rew');
  await shot('slash-rewind','.slash-name');
  await p.clickText('.slash-name','/rewind');
  await p.click(`${composer} [aria-label="Send"]`);
  await shot('rewind','.rewind-preview');
}

// Every group starts clean. In particular, don't carry pending approvals,
// pairing panels, inbox read state or a paused setup into another visit.
async function review([name,w,h,touch,dpr],old,visit) {
  await mock(visit === setup ? '/__mock/reset?fresh=1&unconfigured=1' : '/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device(), c = await wsClient('Review fixtures');
  const rpc = async (method,params) => {
    const r = await c.rpc(method,params);
    if (r.error) throw Error(`${method}: ${q(r.error)}`);
    return r.result;
  };
  try {
    await p.viewport(w,h,touch,dpr);
    if (![firstRun,setup,desktopShell,android].includes(visit)) {
      // Pair before the first navigation, like signIn but without a second
      // page load for every group. Never install a mock token on another origin.
      const {token} = await mock('/api/pair',{code:'123456',device_name:'Review device'});
      if (!token) throw Error('Mock pairing failed');
      await p.send('Page.addScriptToEvaluateOnNewDocument',{source:`if (location.origin===${q(new URL(APP).origin)}) localStorage.setItem('tessera.token',${q(q(token))})`});
      await p.goto(APP,100);
      await p.waitFor(`__mod('lib/store.ts').then(m=>m.state.ready && !!m.state.server && !!${el('.workspace')})`,30000);
    }
    await visit({p,old,rpc,shot:scenes(p,name,old)});
    check(!p.errors.length,`${name}: ${visit.name} has no browser exceptions`,p.errors);
  } catch (err) {
    // Keep collecting independent visits for diagnosis, but fail the suite.
    check(false,`${name} / ${visit.name}`,err.stack);
  } finally {
    c.close();
    await p.close();
    await p.conn.send('Target.disposeBrowserContext',{browserContextId:p.contextId});
  }
}

run(async () => {
  if (process.env.REAL_TOKEN) throw Error('Run ship-shots with the mock only');
  const wanted = (list,name) => !process.env[list] || process.env[list].split(',').includes(name);
  let old = false;
  for (const d of devices) {
    if (!wanted('SHIP_DEVICES',d[0])) continue;
    if (wanted('SHIP_VISITS','workspace')) old = await captureDevice(d);
    for (const visit of [safety,decisions,alerts,computers,desktopShell,firstRun,setup,android,media,
      tasks,bots,knowledge,notes,files,models,chats,privateChat,rewind]) {
      if (wanted('SHIP_VISITS',visit.name)) await review(d,old,visit);
    }
  }
  finish();
});
