// Public plan resets stay localized in-app; browser OS notices stay generic.
import { SHOTS, check, device, finish, mock, openLive, run, signIn, sleep, unfold, wsClient } from './cdp.mjs';

// Drive both real backend event paths. The browser's OS notice stays
// generic; the reset is localized on the authenticated in-app surface.
// `terminal`: the chat stopped at the limit. `older`: a server from before an alert's two lines.
async function alertBodies(p, ws, stamps, { terminal = false, older = false } = {}) {
  const bodies = stamps.map(at => {
    // engine.rs finalization: format!("After {took}: {}", one_line(error, 200)).
    const phrase = `Your Claude plan's weekly limit is reached. It resets at ${at}. Send a message later to continue, or choose another model.`;
    return terminal ? `After 2 h 5 min: ${phrase}` : phrase;
  });
  const [title, kind] = terminal ? ['Stopped by an error', 'error'] : ["Waiting for your Claude plan's limit", ''];
  await ws.rpc('mock_inbox', { no_lines: older });
  await p.eval(`__mod('lib/alerts.ts').then(async m => {
    window.__nativeAlertOld = { notification: window.Notification, visibility: Object.getOwnPropertyDescriptor(document, 'visibilityState'), pref: localStorage.getItem('tessera.browserNotifications') };
    window.__nativeBodies = []; window.__nativeTitles = [];
    window.Notification = class { static permission = 'granted'; constructor(title, options) { window.__nativeBodies.push(options.body); window.__nativeTitles.push(title); } close() {} };
    Object.defineProperty(document, 'visibilityState', {configurable:true, get:() => 'hidden'});
    localStorage.setItem('tessera.browserNotifications', 'true'); m.watchAlerts();
  })`);
  // Sources group identical alerts across devices. Use distinct chats for each
  // delivery scenario, as a real second sender would, without disabling grouping.
  const source = async () => (await ws.rpc('create_session', {title:'Plan reset alerts'})).result.id;
  const shownKeys = [];
  try {
    const hidden = await source();
    for (const body of bodies) await ws.rpc('mock_notify', {session_id:hidden, title, body, kind});
    await p.waitFor(`window.__nativeBodies.length === ${stamps.length}`,6000);
    const generic = await p.eval('({bodies:window.__nativeBodies,titles:window.__nativeTitles})');
    check(generic.bodies.every(body => body === 'New activity. Open Tessera for details.') && generic.titles.every(title => title === 'Tessera'), 'browser OS plan notices reveal neither reset times nor chat details', generic);
    await p.eval(`Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'})`);
    const localized = [];
    const visible = await source();
    for (const body of bodies) {
      const sent = (await ws.rpc('mock_notify', {session_id:visible, title, body, kind})).result;
      const key = `notification:${sent.source_key}`;
      shownKeys.push(key);
      await p.waitFor(`__mod('lib/ui.ts').then(m => m.toasts().some(t => t.key === ${JSON.stringify(key)}))`,6000);
      localized.push(await p.eval(`__mod('lib/ui.ts').then(m => { const t = m.toasts().find(t => t.key === ${JSON.stringify(key)}); m.dismissToast(t.id); return t.message; })`));
    }
    return localized;
  } finally {
    await ws.rpc('mock_inbox', { no_lines: false });
    await p.eval(`__mod('lib/ui.ts').then(m => { for (const t of m.toasts()) if (${JSON.stringify(shownKeys)}.includes(t.key)) m.dismissToast(t.id); })`);
    await p.eval(`(() => {const old=window.__nativeAlertOld; window.Notification=old.notification; if(old.visibility) Object.defineProperty(document,'visibilityState',old.visibility); else delete document.visibilityState; if(old.pref===null) localStorage.removeItem('tessera.browserNotifications'); else localStorage.setItem('tessera.browserNotifications',old.pref); delete window.__nativeAlertOld; delete window.__nativeBodies; delete window.__nativeTitles; })()`);
  }
}

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/claude-code?state=ready');
  const p = await device();
  await p.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  const ws = await wsClient('Claude native parity');
  await signIn(p, 'Claude native');
  for (const [name, width, height, mobile] of [['desktop',1440,900,false], ['phone',344,800,true], ['fold',690,850,true]]) {
    await p.viewport(width,height,mobile);
    for (const theme of ['light','dark']) {
      await p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('theme','${theme}'))`);
      for (const mode of ['weekly','missing','credits','waiting','dst-before','dst-after']) {
        const f = await mock(`/__mock/claude-native?mode=${mode}`);
        check(typeof f.id === 'string',`${name}/${theme}/${mode}: fixture session created`,f);
        await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${f.id}',{pane:m.workspace.focused()}))`);
        try { await p.waitFor(`document.querySelector('.pane.focused .notice')`,6000); }
        catch (e) {
          console.log('native debug',f, await p.eval(`({text:document.querySelector('.pane.focused')?.textContent,panes:[...document.querySelectorAll('.pane')].map(e=>e.textContent.slice(0,300)),errors:window.__errors})`),p.errors);
          await p.shot(`${SHOTS}/claude-native-error.png`);
          throw e;
        }
        await sleep(100);
        await p.eval(`document.querySelectorAll('.pane.focused .steps-head[aria-expanded="false"]').forEach(b => b.click())`);
        await p.waitFor(`document.querySelector('.pane.focused .subagents')`,6000);
        const shown = await p.eval(`(() => { const root = document.querySelector('.pane.focused'); const notice = root.querySelector('.notice'); return { text: notice.textContent, notices: root.querySelectorAll('.notice').length, width: notice.getBoundingClientRect().width, pageWidth: document.documentElement.scrollWidth, cards: root.querySelectorAll('.tool').length, helper: !!root.querySelector('.subagents'), raw: root.textContent.includes('mcp__tessera__') }; })()`);
        check(shown.helper, `${name}/${theme}/${mode}: native agent result uses the shared helper card`,shown);
        check(shown.notices === 1 && !shown.raw && !shown.text.includes('Claude Code:'), `${name}/${theme}/${mode}: one native notice, no raw prefix`,shown);
        check(shown.width <= width && shown.pageWidth <= width && shown.cards >= 4, `${name}/${theme}/${mode}: notice fits; four native file/reader cards`,shown);
        if (mode === 'weekly' || mode === 'waiting') check(/Oct 12.*12:00.*EDT/.test(shown.text) && !shown.text.includes('T16:00:00Z'),`${name}/${theme}/${mode}: reset in user's New York zone`,shown.text);
        if (mode === 'missing') check(shown.text.includes("didn't report a reset time") && !/resets at/.test(shown.text),`${name}/${theme}: missing reset is not guessed`,shown.text);
        if (mode === 'credits') check(shown.text.includes('needs usage credits') && !shown.text.includes("I'll continue"),`${name}/${theme}: purchase-needed is not retried`,shown.text);
        if (mode === 'dst-before') check(/Nov 1.*1:59.*EDT/.test(shown.text) && !shown.text.includes('T05:59:00Z'),`${name}/${theme}: before fall-back is 1:59 EDT`,shown.text);
        if (mode === 'dst-after') check(/Nov 1.*1:01.*EST/.test(shown.text) && !shown.text.includes('T06:01:00Z'),`${name}/${theme}: after fall-back is 1:01 EST`,shown.text);
        if (mode === 'waiting') {
          check(shown.text.includes('Stop cancels the wait'),`${name}/${theme}: unattended wait explains Stop`,shown.text);
          check(await p.eval(`!!document.querySelector('.pane.focused .send-btn.stop')`),`${name}/${theme}: waiting turn keeps native Stop control`);
        }
        if (mode === 'weekly') {
          await p.eval(`document.querySelector('.pane.focused .notice').scrollIntoView({block:'start'})`);
          await p.shot(`${SHOTS}/claude-native-reset-${name}-${theme}.png`);
        }
      }
      const resets = ['2026-11-01T05:59:00Z','2026-11-01T06:01:00Z'];
      const local = (bodies) => bodies.length === 2 && /Nov 1.*1:59.*EDT/.test(bodies[0]) && /Nov 1.*1:01.*EST/.test(bodies[1]);
      for (const older of [false, true]) {
        const system = await alertBodies(p, ws, resets, { older });
        check(local(system) && system.every(body => body.startsWith("Your Claude plan's")), `${name}/${theme}: in-app notifications use device-local reset on both DST sides${older ? ', from an older server too' : ''}`,system);
      }
      const terminal = await alertBodies(p, ws, resets, { terminal: true, older: true });
      check(local(terminal) && terminal.every(body => body.startsWith("After 2 h 5 min: Your Claude plan's")), `${name}/${theme}: finalization terminal envelope of an older server localizes the plan reset`,terminal);
      const stopped = await alertBodies(p, ws, resets, { terminal: true });
      check(stopped.length === 2 && stopped.every(body => body === 'Failed: Usage limit reached'), `${name}/${theme}: a chat that stopped at the limit says so in a few words, without a raw time`,stopped);
      let nativeTransition;
      for (const [engine,model] of [['native',{provider:'anthropic',model:'claude-sonnet-5-5'}], ['bridge',{provider:'claude-code',model:'sonnet'}]]) {
        const info = (await ws.rpc('create_session',{title:`native ${engine}`,model})).result;
        await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${info.id}',{pane:m.workspace.focused()}))`);
        const t = '.pane.focused';
        await p.waitFor(`document.querySelector('${t} .composer')`,6000);
        const text = 'native streaming remains here. '.repeat(16);
        await ws.rpc('mock_stream',{session_id:info.id,text,thinking:600,chunk:[20,30],delay:[35,45]});
        check(await openLive(p), `${name}/${theme}/${engine}: the running turn opens to show its reasoning`);
        // Opened, the running turn should show its reasoning as it streams. Checked briefly (the reply streams
        // on meanwhile) and not awaited, so the rest still runs.
        const reasoning = await p.waitFor(`document.querySelector('${t} .thinking.live .thinking-head')`,1200).then(() => true, () => false);
        check(reasoning, `${name}/${theme}/${engine}: the opened running turn shows its live reasoning`);
        if (reasoning) await p.eval(`document.querySelector('${t} .thinking.live .thinking-head').click()`);
        await p.waitFor(`document.querySelector('${t} .msg-assistant .md.streaming > p')`,6000);
        await p.eval(`document.querySelector('${t} .msg-assistant .md.streaming > p').__native = 1`);
        const samples = await p.eval(`new Promise(resolve => { const sizes=[]; let i=0; const timer=setInterval(() => { sizes.push(document.querySelector('${t} .msg-assistant .md')?.textContent.length ?? 0); if (++i===12) {clearInterval(timer);resolve(sizes);} },35); })`);
        check(samples.every((n,i) => i === 0 || n >= samples[i-1]), `${name}/${theme}/${engine}: streamed text never shrinks`,samples);
        await p.waitFor(`!document.querySelector('${t} .md.streaming') && !document.querySelector('${t} .send-btn.stop')`,6000);
        const final = await p.eval(`(() => { const md=document.querySelector('${t} .msg-assistant .md'); return {text:md.textContent,kept:md.firstElementChild.__native===1,fold:document.querySelector('${t} .turn-fold-head')?.textContent ?? ''}; })()`);
        // Done, the reasoning folds into the turn's one line, the same for both engines.
        await unfold(p);
        final.thinking = /^Thought/.test(final.fold) && !!(await p.eval(`document.querySelector('${t} .thinking .thinking-head')`));
        check(final.text.trim()===text.trim() && final.thinking, `${name}/${theme}/${engine}: same final text and thinking`,final);
        if (engine === 'native') nativeTransition = final.kept;
        else check(final.kept === nativeTransition, `${name}/${theme}: bridge uses the native final DOM reconciliation`,{native:nativeTransition,bridge:final.kept});
      }
      await p.shot(`${SHOTS}/claude-native-${name}-${theme}.png`);
    }
  }
  // A second device zone sees the same instant, not the server's local time.
  await p.send('Emulation.setTimezoneOverride', {timezoneId:'Asia/Tokyo'});
  const f = await mock('/__mock/claude-native?mode=weekly');
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${f.id}',{pane:m.workspace.focused()}))`);
  await p.waitFor(`document.querySelector('.pane.focused .notice')`,6000);
  const text = await p.eval(`document.querySelector('.pane.focused .notice').textContent`);
  check(/Oct 13.*1:00/.test(text), 'reset crosses midnight correctly in Tokyo',text);
  const systemTokyo = await alertBodies(p, ws, ['2026-10-12T16:00:00Z']);
  check(systemTokyo.length === 1 && /Oct 13.*1:00/.test(systemTokyo[0]), 'in-app reset also crosses midnight in Tokyo',systemTokyo);
  const untouched = await p.eval(`__mod('lib/claude-limit.ts').then(m => m.claudeLimitText('An unrelated note. It resets at 2026-10-12T16:00:00Z.'))`);
  check(untouched.endsWith('T16:00:00Z.'), 'unrelated notices are not rewritten',untouched);
  ws.close();
  await p.close();
  finish('Claude native');
});
