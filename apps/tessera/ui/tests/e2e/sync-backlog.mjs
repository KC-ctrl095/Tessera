import { check, device, finish, mock, run, signIn } from './cdp.mjs';

run(async () => {
  for (const [name, width, height, mobile] of [['desktop',1440,900,false],['phone',412,915,true],['cover',344,882,true],['fold',841,701,true]]) for (const theme of ['dark','light']) {
  const engine = theme === 'light' ? 'claude-code' : 'native';
  const label = name + ' ' + theme + ' ' + engine;
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device();
  await p.viewport(width, height, mobile);
  await signIn(p, 'Chat catch up').catch(async (error) => {
    console.log('page errors', p.errors, await p.eval('document.body.innerText'));
    throw error;
  });
  await p.theme(theme);
  const result = await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/workspace.ts')]).then(async ([s,w]) => {
    const original = s.api.getSession;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const template = JSON.parse(JSON.stringify(Object.values(s.state.sessions)[0].info));
    if (${JSON.stringify(engine)} === 'claude-code') template.model = {provider:'claude-code', model:'haiku'};
    const entry = (seq, text) => ({seq, ts: Date.now(), kind: 'assistant', content: [{type:'text', text}], model: template.model});
    const snapshots = new Map();
    const calls = [];
    let hold;
    s.api.getSession = async (id, since) => {
      if (!snapshots.has(id)) return original(id, since);
      calls.push({id,since});
      const snap = JSON.parse(JSON.stringify(snapshots.get(id)));
      snap.entries = snap.entries.filter(e => since == null || e.seq > since);
      if (hold?.id === id) { const h = hold; hold = null; await h.promise; }
      return snap;
    };
    const make = id => {
      const info = {...template, id, title:id, revision:1, last_seq:1, status:'idle'};
      s.upsertSession(info);
      snapshots.set(id, {info, entries:[entry(1,'Before')], history_revision:0, streaming:null, approvals:[], queued:[], children:[]});
      return snapshots.get(id);
    };
    let ids = [];
    s.setOpenSessionsProvider(() => ids);
    const out = {};
    try {
      const id = 'sync-hole'; ids = [id];
      const snap = make(id);
      await s.loadSession(id, false);
      snap.entries.push(entry(2, 'The answer that went missing'), entry(3, 'A later step'));
      snap.info = {...snap.info, revision:3, last_seq:3};
      // The reader missed seq 2 under backpressure, then resumed and heard seq 3.
      s.applyEvent({type:'entry_added', session_id:id, entry:snap.entries[2]});
      s.applyEvent({type:'session_updated', session:snap.info});
      await s.resyncOpen();
      await wait(500);
      out.hole = s.state.sessions[id].entries.map(e => e.seq);
      out.holeSince = calls.filter(c => c.id === id).map(c => c.since ?? null);

      const first = 'sync-first'; ids = [first];
      const newer = make(first);
      let release;
      hold = {id:first, promise:new Promise(r => release = r)};
      const pending = s.loadSession(first, false);
      await wait(50);
      newer.entries.push(entry(2, 'First answer arrived during the first snapshot'));
      newer.info = {...newer.info, revision:2, last_seq:2};
      const firstResync = s.resyncOpen();
      release();
      await Promise.all([pending, firstResync]);
      await wait(900);
      out.first = s.state.sessions[first].entries.map(e => e.seq);

      const last = 'sync-last'; ids = [last];
      const final = make(last);
      await s.loadSession(last, false);
      let releaseLast;
      hold = {id:last, promise:new Promise(r => releaseLast = r)};
      const third = s.loadSession(last, true, 2);
      await wait(50);
      final.entries.push(entry(2, 'The newest answer'));
      final.info = {...final.info, revision:2, last_seq:2};
      // Even a resync during the last allowed race-retry must not be forgotten.
      const resync = s.resyncOpen();
      releaseLast();
      await Promise.all([third, resync]);
      await wait(900);
      out.last = s.state.sessions[last].entries.map(e => e.seq);

      const resume = 'sync-resume'; ids = [resume];
      const fresh = make(resume);
      await s.loadSession(resume, false);
      fresh.entries.push(entry(2,'Answer completed while the app was asleep'));
      fresh.info = {...fresh.info, revision:2, last_seq:2};
      const live = await __mod('lib/liveness.ts');
      live.checkLive(true);
      await wait(600);
      out.resume = s.state.sessions[resume].entries.map(e => e.seq);
      const repair = 'sync-placeholders'; ids = [repair];
      const done = make(repair);
      done.info = {...done.info, status:'running'};
      done.streaming = {model:template.model, content:[{type:'text', text:'Working'}], running_tools:[{call_id:'task', name:'task', arguments:{}}]};
      done.children = Array.from({length:6}, (_,n) => ({...template,id:'sync-helper-'+n,parent_id:repair,kind:'subagent',status:'running',steps:0,revision:1}));
      await s.loadSession(repair, false);
      done.info = {...done.info,status:'idle',revision:2,last_seq:3};
      done.streaming = null;
      done.entries.push({seq:2,ts:Date.now(),kind:'tool_result',call_id:'task',name:'task',content:[{type:'text',text:'Done'}],is_error:false},entry(3,'Final answer'));
      done.children = done.children.map(c => ({...c,status:'idle',steps:7,revision:2}));
      // Only a later entry was received. The finished tool, helpers and stream were lost.
      s.applyEvent({type:'entry_added',session_id:repair,entry:done.entries[2]});
      await s.resyncOpen();
      const repaired = s.state.sessions[repair];
      out.repaired = !repaired.streaming && !Object.keys(repaired.running).length && !!repaired.results.task && done.children.every(c => s.state.sessions[c.id].info.status === 'idle' && s.state.sessions[c.id].info.steps === 7);

      const crossed = 'sync-crossed'; ids = [crossed];
      const older = make(crossed);
      older.info = {...older.info,status:'running'};
      older.streaming = {model:template.model,content:[{type:'text',text:'Old draft'}],running_tools:[]};
      await s.loadSession(crossed,false);
      let releaseCrossed;
      hold = {id:crossed,promise:new Promise(r => releaseCrossed=r)};
      const stale = s.loadSession(crossed,true);
      await wait(50);
      s.applyEvent({type:'session_updated',session:{...older.info,status:'idle',revision:2}});
      releaseCrossed();
      await stale;
      out.crossed = !s.state.sessions[crossed].streaming;
      return out;
    } finally {
      s.api.getSession = original;
      s.setOpenSessionsProvider(() => Object.values(w.workspace.panes).flatMap(p => p.content.type === 'chat' && p.content.sessionId ? [p.content.sessionId] : []));
    }
  })`);
  console.log(label, JSON.stringify(result));
  check(result.hole.includes(2), label + ' resync fills a missing answer before a newer delivered entry', result);
  check(result.first.includes(2), 'resync during the first snapshot is not skipped', result.first);
  check(result.last.includes(2), 'an explicit resync is not lost at the snapshot retry limit', result.last);
  check(result.resume.includes(2), 'foregrounding repairs an idle chat even when its completion event was missed', result.resume);
  check(result.repaired, label + ' catch up clears stale streams and tasks and refreshes all six helper cards', result);
  check(result.crossed, label + ' an older snapshot cannot resurrect a stream after completion', result);
  await p.close();
  }
  finish();
});
