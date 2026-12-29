// The Android app under Automatic, through a synthetic Android bridge (as in
// assistant.mjs): dictation is heard by the person's own server when that
// can show live words, a conversation by the phone's recognizer, and a
// recognizer without the language hands over to the server quietly.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, sleep } from './cdp.mjs';

function shell(token) {
  return `(() => {
    const callbacks={}, listeners={}, pending=new Map(); let id=0,rid=0,ws;
    window.__phone = { listens: 0, cancels: 0, said: [] };
    const emit=(event,payload)=>(listeners[event]||[]).forEach(id=>callbacks[id]?.({event,id:1,payload}));
    window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
    window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main',windowLabel:'main'}},transformCallback(cb){callbacks[++id]=cb;return id},unregisterCallback(){},async invoke(cmd,args={}){
      switch(cmd){
        case 'plugin:event|listen':(listeners[args.event]||=[]).push(args.handler);return args.handler;
        case 'plugin:event|unlisten':return null;
        case 'servers_get':return {servers:[{id:'srv_mock',name:'Mock',endpoints:[location.origin],headers:{},token:'',serverKey:'',deviceName:'Phone voice test'}],active:'srv_mock'};
        case 'servers_save':return null;
        case 'server_connect':if(!ws){ws=new WebSocket(location.origin.replace(/^http/,'ws')+'/api/ws?token='+encodeURIComponent(${JSON.stringify(token)}));ws.onopen=()=>emit('tessera://status',{state:'connected',serverId:'srv_mock',endpoint:location.origin,error:null,encrypted:true, epoch: 1});ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.event)emit('tessera://event',m.event);else if(pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(m.error):p.resolve(m.result??null)}}}return null;
        case 'rpc':return new Promise((resolve,reject)=>{const id=++rid;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method:args.request.method,params:args.request.params}))});
        case 'assistant_watch':return null;
        case 'assistant_take_pending':return {pending:false,listen:false};
        case 'voice_status':return {listen:true,speak:true};
        // The phone's recognizer: counted, and able to fail as Android reports it.
        case 'voice_listen':__phone.listens++;__phone.events=args.events;if(__phone.refuse)throw 'Could not start on-device recognition. Try On my server.';return null;
        case 'voice_cancel':__phone.cancels++;return null;
        case 'voice_say':__phone.said.push(args.text);return null;
        case 'voice_finish':case 'voice_quiet':case 'app_resumed':case 'server_disconnect':case 'notifications_get':case 'notifications_seen':case 'notifications_take_opened':return null;
        default:throw 'command '+cmd+' not found';
      }
    }};
    // The microphone the app opens for the server: counted, and silent until told to talk.
    const Native = AudioContext;
    window.__mic = { opens: 0, stops: 0, gain: 0 };
    navigator.mediaDevices.getUserMedia = async () => {
      const track = Object.assign(new EventTarget(), { stop() { __mic.stops++; } });
      __mic.opens++;
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    };
    window.AudioContext = class extends Native {
      createMediaStreamSource() {
        const osc = this.createOscillator(), gain = this.createGain();
        gain.gain.value = __mic.gain;
        __mic.talk = value => { __mic.gain = gain.gain.value = value; };
        osc.connect(gain); osc.start(); return gain;
      }
    };
  })()`;
}
const phase = name => `document.querySelector('.voice-status')?.dataset.phase === '${name}'`;
const voice = params => `__mod('lib/store.ts').then(m => m.call({method:'mock_voice', params:${JSON.stringify(params)}}))`;
const save = engine => `__mod('lib/store.ts').then(async m => { const c = await m.api.getVoice(); await m.api.saveVoice({ ...c, engine: ${JSON.stringify(engine)} }, null); })`;
const counts = `({ listens: __phone.listens, opens: __mic.opens })`;
const dictate = '[aria-label="Voice input"]', talk = '[aria-label="Start voice conversation"]';
const errors = `[...document.querySelectorAll('.toast')].map(t => t.textContent).filter(t => /recogni|server|voice/i.test(t))`;
async function until(p, expression, note) {
  for (let i = 0; i < 100; i++) { if (await p.eval(expression)) return true; await sleep(100); }
  console.log('voice-phone timeout', note, await p.eval(`({ phase: document.querySelector('.voice-status')?.dataset.phase, note: document.querySelector('.voice-status')?.textContent, toasts: [...document.querySelectorAll('.toast')].map(e => e.textContent), phone: window.__phone && { listens: __phone.listens }, mic: window.__mic })`));
  return false;
}
// A new chat's composer sits mid-screen, so its buttons move while it grows back after voice:
// wait for the microphone to stand still before the next tap.
const still = p => p.eval(`new Promise(done => { let last, same = 0; const tick = () => { const r = document.querySelector(${JSON.stringify(dictate)})?.getBoundingClientRect(); const now = r && r.x + ',' + r.y; same = now && now === last ? same + 1 : 0; last = now; if (same < 10) requestAnimationFrame(tick); else done(true); }; tick(); })`);
const end = async p => { await p.eval(`document.querySelector('[aria-label="End voice conversation"], [aria-label="Cancel dictation"]')?.click()`); await until(p, `!document.querySelector('.voice-status') && !!document.querySelector('${dictate}:enabled')`, 'voice ends'); await still(p); };

run(async () => {
  for (const [label, w, h] of [['cover', 344, 882], ['phone', 412, 915], ['fold', 769, 693], ['tablet', 1316, 822]]) {
    await mock('/__mock/reset');
    const token = (await (await fetch(MOCK + '/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '123456', device_name: 'Phone voice test' }) })).json()).token;
    const p = await device(); await p.viewport(w, h, true, 2);
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: shell(token) });
    await p.goto(APP);
    await p.waitFor(`document.querySelector(${JSON.stringify(dictate)})`, 20000);
    // A server that shows live words and is ready to listen.
    await p.eval(voice({ stream: true }));
    await p.eval(save('auto'));

    // Dictation: the server hears it, the phone's recognizer is never started.
    await p.click(dictate);
    check(await until(p, phase('listening'), 'dictation starts'), `${label}: dictation starts`);
    check(JSON.stringify(await p.eval(counts)) === JSON.stringify({ listens: 0, opens: 1 }), `${label}: Automatic dictation opens the microphone for the server and never the phone's recognizer`, await p.eval(counts));
    await p.eval(`__mic.talk(.5)`);
    check(await until(p, `document.querySelector('.composer textarea').value.includes('Please tell me a short story')`, 'live words'), `${label}: the server's live words appear in the message box`);
    await p.eval(`__mic.talk(0)`);
    await p.key('Enter', 'Enter', 0, 13);
    check(await until(p, `!document.querySelector('.voice-status')`, 'dictation ends'), `${label}: dictation ends`);
    const requests = (await p.eval(voice({}))).requests.map(r => r.method);
    check(requests.includes('listen_start') && requests.includes('listen_end') && await p.eval(`document.querySelector('.composer textarea').value === 'Please tell me a short story about the moon'`),
      `${label}: the words are the server's final hearing`, requests.filter(r => r !== 'listen_audio'));
    await p.eval(`__mod('lib/workspace.ts').then(m => m.setDraft(m.workspace.focused(), ''))`);

    // A conversation: the phone's recognizer, no microphone opened for the server.
    // (Send keeps its place for a second once the box is empty, so that a second press of it starts no talk.)
    await p.waitFor(`document.querySelector(${JSON.stringify(`${talk}:enabled`)})`);
    await p.click(talk);
    check(await until(p, phase('listening'), 'conversation starts'), `${label}: conversation starts`);
    check(JSON.stringify(await p.eval(counts)) === JSON.stringify({ listens: 1, opens: 1 }), `${label}: an Automatic conversation keeps the phone's recognizer`, await p.eval(counts));
    await end(p);

    // Settings says where the sound goes.
    await p.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab('web'))`);
    await p.waitFor(`document.querySelector('#voice-recognition')`);
    check(await until(p, `document.querySelector('#voice-recognition').textContent.includes('this server, conversations on this device')`, 'settings answer'), `${label}: Settings names both places`);
    await p.eval(`document.querySelector('#voice-recognition .setting-disclose')?.click()`);
    check(await until(p, `/heard by your own server when it is ready: the sound goes there encrypted/.test(document.querySelector('#voice-recognition').textContent) && /Voice conversations keep using the phone's own recognizer/.test(document.querySelector('#voice-recognition').textContent)`, 'settings wording'), `${label}: Settings explains dictation and conversation in plain words`);
    check(await p.eval(`(() => { const s = document.querySelector('.settings-body'); return s.scrollWidth <= s.clientWidth + 1; })()`), `${label}: the wording fits the screen`);
    for (const theme of ['dark', 'light']) { await p.theme(theme); await p.eval(`document.querySelector('#voice-recognition').scrollIntoView({ block: 'start' })`); await sleep(150); await p.shot(`${SHOTS}/voice-phone-${label}-${theme}-settings.png`); }
    await p.eval(`__mod('lib/ui.ts').then(m => m.setSettingsTab(null))`);
    await p.waitFor(`document.querySelector(${JSON.stringify(dictate)})?.checkVisibility()`);

    // A server without live words: dictation stays on the phone, and Settings says so.
    await p.eval(voice({ stream: false }));
    await p.click(dictate);
    check(await until(p, phase('listening'), 'device dictation'), `${label}: dictation starts on the phone`);
    check(JSON.stringify(await p.eval(counts)) === JSON.stringify({ listens: 2, opens: 1 }), `${label}: without live words on the server, dictation stays on the phone`, await p.eval(counts));
    await end(p);

    // "On this device" is kept as chosen even when the server could.
    await p.eval(voice({ stream: true })); await p.eval(save('device'));
    await p.click(dictate);
    check(await until(p, phase('listening'), 'chosen device'), `${label}: chosen device dictation starts`);
    check(JSON.stringify(await p.eval(counts)) === JSON.stringify({ listens: 3, opens: 1 }), `${label}: "On this device" is respected for dictation`, await p.eval(counts));
    await end(p);
    await p.eval(save('server'));
    await p.click(talk);
    check(await until(p, phase('listening'), 'chosen server'), `${label}: chosen server conversation starts`);
    check(JSON.stringify(await p.eval(counts)) === JSON.stringify({ listens: 3, opens: 2 }), `${label}: "On my server" is respected for a conversation`, await p.eval(counts));
    await end(p);

    // The phone's recognizer lacks the language: the server takes over, without an error.
    await p.eval(save('auto'));
    await p.click(talk);
    check(await until(p, phase('listening'), 'conversation before the failure'), `${label}: conversation starts on the phone`);
    check((await p.eval(counts)).listens === 4, `${label}: the phone's recognizer was tried`);
    await p.eval(`__phone.events.onmessage({ error: 'On-device recognition stopped (13). Try On my server.' })`);
    check(await until(p, `__mic.opens === 3`, 'the fallback opens the microphone'), `${label}: the server listens instead`);
    await sleep(300);
    check(await p.eval(`${phase('listening')} && !(${errors}).length`), `${label}: the hand-over is quiet and the conversation goes on`, await p.eval(errors));
    await end(p);
    await p.click(talk);
    check(await until(p, phase('listening'), 'conversation after the failure'), `${label}: the next conversation starts`);
    check(JSON.stringify(await p.eval(counts)) === JSON.stringify({ listens: 4, opens: 4 }), `${label}: the next tap goes straight to the server`, await p.eval(counts));
    await end(p);
    // A busy live engine keeps recording. Only a tap moves dictation to
    // the recognizer on this phone, without changing the saved route.
    await p.eval(voice({ stream: true, stream_case: 'busy' }));
    await p.click(dictate);
    await p.waitFor(phase('listening'));
    await p.eval(`__mic.talk(.5)`);
    const use = `Array.from(document.querySelectorAll('.voice-status button')).find(b => b.textContent === 'Use device')`;
    await p.waitFor(`!!(${use})`);
    check(await p.eval(`__phone.listens === 4 && (${use}).getBoundingClientRect().right <= innerWidth && (${use}).offsetHeight >= 44`), `${label}: a failed stream offers the device and does not start it`);
    await p.shot(`${SHOTS}/voice-recovery-${label}.png`);
    await p.clickText('.voice-status button', 'Use device');
    await p.waitFor(`__phone.listens === 5 && ${phase('listening')}`);
    await p.eval(`__phone.events.onmessage({ text:'a fresh start', final:true })`);
    check(await p.eval(`document.querySelector('.composer textarea').value.endsWith('a fresh start') && __mic.opens === __mic.stops`), `${label}: only the phone listens after the tap`);
    await end(p);
    check(!p.errors.length, `${label}: no uncaught errors`, p.errors);
    await p.close();
  }
  finish();
});
