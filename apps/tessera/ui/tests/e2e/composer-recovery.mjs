import { SHOTS, check, device, finish, mock, run, signIn } from './cdp.mjs';

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  let p = await device();
  await p.viewport(1440, 900);
  await signIn(p, 'Composer recovery');
  const setup = async () => {
    const [s, w, a, m, { backend }, { WsTransport }, out] = await Promise.all([
      __mod('lib/store.ts'), __mod('lib/workspace.ts'), __mod('lib/actions.ts'),
      __mod('lib/mosaicSync.ts'), __mod('lib/backend.ts'), __mod('lib/transport.ts'), __mod('lib/send.ts'),
    ]);
    await out.outbox.load();
    await s.bootstrap();
    const ids = Object.values(s.state.sessions).filter(x => x.info.kind === 'chat').map(x => x.info.id);
    const pane = w.newChat({ beside: true });
    const ta = (id = pane) => document.querySelector(`[data-pane-id="${id}"] .composer textarea`);
    const go = (id = pane) => ta(id).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const file = { id: 'file', kind: 'file', name: 'reading.txt', mime: 'text/plain', data: 'SGVsbG8=' };
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const until = async predicate => {
      for (let i = 0; i < 300; i++) { if (predicate()) return; await frame(); }
      throw Error('The composer did not reach the expected state');
    };
    const hero = async () => { w.newChat({ pane }); await until(() => ta()); await frame(); };
    const sid = () => w.workspace.panes[pane].content.sessionId;
    /** What this tile's chat holds that has not reached the server, and what is kept of it on this device. */
    const unsent = (id = sid()) => (s.state.sessions[id]?.pending ?? []).filter(p => !p.sent);
    const kept = () => new Promise(done => {
      const open = indexedDB.open('tessera-unsent');
      open.onupgradeneeded = () => open.transaction.abort();
      open.onerror = () => done('[]');
      open.onsuccess = () => { const all = open.result.transaction('messages').objectStore('messages').getAll(); all.onsuccess = () => { open.result.close(); done(JSON.stringify(all.result)); }; };
    });
    const open = async (id = ids[0]) => { w.openSession(id, { pane }); await s.ensureLoaded(id); await until(() => ta()); };
    Object.assign(window, { fx: { s, w, a, m, pane, ids, ta, go, file, frame, until, hero, open, sid, unsent, kept, startChat: out.startChat, backend, WsTransport } });
  };
  await p.eval(`(${setup})()`);
  const step = async (label, fn, arg) => {
    const results = await p.eval(`(${fn})(fx, ${JSON.stringify(arg)})`);
    for (const [name, pass] of Object.entries(results)) check(pass, `${label} ${name}`, results);
  };
  await step('1', async ({ backend, WsTransport, s, w, startChat, hero, until, frame, pane }) => {
    const saved = (await backend.getConfig()).servers[0];
    const network = new WsTransport(false);
    const A = { ...saved, id: 'a', endpoints: [] }, B = { ...saved, id: 'b' };
    let cfg = { servers: [A, B], active: 'a' };
    network.getConfig = async () => cfg;
    network.saveConfig = async value => { cfg = value; };
    try {
      await network.connect();
      const message = network.call({ method: 'create_session', params: {} }).then(() => false, () => true);
      await network.switchTo('b');
      const rejected = await message;
      await network.switchTo('a');
      const wait = network.call({ method: 'hello' });
      A.endpoints = B.endpoints;
      await network.connect();
      const reconnected = !!await wait;
      await hero();
      const original = { ...s.api };
      let release, continued = false;
      const creation = await original.createSession({});
      s.api.createSession = () => new Promise(r => release = r);
      s.api.send = async () => { continued = true; };
      const first = w.workspaceServer();
      void startChat(pane, { content: [{ type: 'text', text: 'For the first server' }], files: [], delivery: 'steer' });
      await until(() => release);
      s.resetServerState(); w.loadWorkspace('different');
      release(creation);
      await frame(); await new Promise(r => setTimeout(r, 100));
      s.resetServerState(); w.loadWorkspace(first);
      Object.assign(s.api, original);
      await s.bootstrap();
      return { 'offline request rejected instead of sent to B': rejected, 'same-server reconnect wakes request': reconnected, 'first send cannot continue after destination changes': !continued };
    } finally { await network.disconnect(); }
  });
  await step('2', async ({ w, a, pane, hero, file, frame }) => {
    await hero();
    const ordinary = w.draftIdentity(pane);
    a.newPrivateChat({ pane });
    const privateId = w.draftIdentity(pane);
    w.setDraft(pane, 'Private notes');
    const prep = w.prepareAttachments(privateId);
    await hero();
    prep.append(file); prep.finish();
    const clean = ordinary !== privateId && !w.getDraft(pane) && !w.composerAttachments(ordinary).length;
    w.openPrivateDraft(privateId);
    await frame();
    const recovered = w.isPrivatePane(pane) && w.getDraft(pane) === 'Private notes' && w.composerAttachments(privateId).length === 1;
    w.discardPrivateDraft(privateId);
    return { 'ordinary hero does not inherit private text or late attachment': clean, 'explicit recovery opens the private draft': recovered };
  });
  await step('lost reply', async ({ s, w, pane, open, go, until, frame, backend, unsent, kept }) => {
    const info = await s.api.createSession({});
    await open(info.id);
    const key = 'sk-proj-' + 'R8w3Mn7Qc2Vp9Lt5Fa1Hs6Dk4Gb0Zx'; // not an issued key
    const words = `Use my OpenAI key ${key} for the script`;
    const handle = backend.onMessage, transmit = backend.send, load = s.api.getSession;
    const stored = () => JSON.stringify(localStorage).includes(key);
    const drafted = () => !!w.getDraft(pane) || w.draftBackup().includes(key) || stored();
    const bubble = () => document.querySelector(`[data-pane-id="${pane}"] .msg-user.pending`);
    let echo, reply;
    try {
      s.api.getSession = () => new Promise(() => {}); // the look whether it arrived takes its time
      backend.onMessage = function (raw) {
        const { event, id } = JSON.parse(raw);
        if (id != null && id === reply) return;
        if (event?.type === 'entry_added' && event.session_id === info.id && event.entry.kind === 'user') echo = event;
        else handle.call(this, raw);
      };
      backend.send = function (ws, raw) {
        const request = JSON.parse(raw);
        if (request.method === 'send' && request.params?.session_id === info.id) reply = request.id;
        transmit.call(this, ws, raw);
      };
      w.setDraft(pane, words);
      await until(stored); // Prove we removed a draft that was already on disk.
      go();
      await until(() => echo);
      backend.failPending('Connection lost');
      await until(() => unsent()[0]?.waits);
      await frame();
      const said = bubble()?.querySelector('.bubble-text').innerText, marked = said === 'Use my OpenAI key OpenAI API key for the script' && !document.body.innerHTML.includes(key);
      const blamed = document.body.innerText.match(/.*(not sent|failed).*/i)?.[0];
      if (!marked || blamed) console.log('  what it says:', JSON.stringify({ said, blamed }));
      const before = drafted();
      // Identical cleaned words from another device are not evidence about this send.
      s.applyEvent({ ...echo, entry: { ...echo.entry, seq: 0, client_id: '1-other' } });
      const unrelated = unsent().length === 1;
      s.applyEvent(echo);
      await frame(); await new Promise(r => setTimeout(r, 200));
      return {
        'processed text never returns to the editor or the saved drafts': !before && !drafted(),
        'my words wait in my message, a mark in place of the key': marked,
        'uncertain delivery is not called not sent': !blamed,
        'identical words with a different id do not take its place': unrelated,
        'the matching rewritten message does, and what I typed is nowhere on the device any more': !unsent().length && echo.entry.content.some(p => p.text?.includes('$OPENAI_API_KEY')) &&
          !document.body.innerHTML.includes(key) && !(await kept()).includes(key),
      };
    } finally { backend.onMessage = handle; backend.send = transmit; s.api.getSession = load; w.setDraft(pane, ''); }
  });
  await step('3', async ({ s, w, pane, hero, go, file, until, unsent, sid }) => {
    await hero();
    w.setDraft(pane, 'First message');
    w.setComposerAttachments(w.draftIdentity(pane), [file]);
    const send = s.api.send;
    let reject;
    try {
      s.api.send = () => new Promise((_, no) => reject = no);
      go(); await until(() => reject);
      reject(Object.assign(Error('Not connected'), { code: 'not_sent' })); await until(() => unsent()[0]?.waits);
      s.api.send = send;
      const [m] = unsent(), id = sid();
      const held = m.content[0].text === 'First message' && m.files[0]?.name === file.name && !w.getDraft(pane) && !w.composerAttachments(w.draftIdentity(pane)).length;
      const users = () => s.state.sessions[id].entries.filter(e => e.kind === 'user');
      await until(() => users().length);
      return { 'new chat holds the message that could not go, with its file, and nothing comes back into the box': held,
        'it goes by itself, once': !unsent().length && users().length === 1 && JSON.stringify(users()[0].content).includes(file.name) };
    } finally { s.api.send = send; }
  });
  await step('4', async ({ s, w, pane, open, go, file, frame }) => {
    await open();
    w.setDraft(pane, 'With a file');
    const prep = w.prepareAttachments(w.draftIdentity(pane));
    const original = s.api.send, sent = [];
    try {
      s.api.send = async (...args) => { sent.push(args); };
      await frame();
      const disabled = document.querySelector(`[data-pane-id="${pane}"] .send-btn:not(.stop)`)?.disabled;
      go(); await frame();
      const blocked = sent.length === 0;
      prep.append(file); prep.finish(); await frame();
      if (blocked) { go(); await frame(); }
      return { 'button disabled during file read': disabled, 'keyboard cannot send until all files are ready': blocked && sent.length === 1 && sent[0][3][0]?.name === file.name };
    } finally { prep.finish(); s.api.send = original; w.setDraft(pane, ''); w.setComposerAttachments(w.draftIdentity(pane), []); }
  });
  for (const command of ['queue', 'steer']) await step(`5 ${command}`, async ({ s, w, pane, open, go, frame }, command) => {
    await open();
    const original = s.api.send, releases = [];
    try {
      s.api.send = () => new Promise(r => releases.push(r));
      w.setDraft(pane, `/${command} Please check again`);
      go(); go(); await frame();
      w.setDraft(pane, 'Next draft');
      releases.forEach(r => r()); await frame();
      return { 'claimed once before waiting': releases.length === 1, 'acknowledgement preserves newer draft': w.getDraft(pane) === 'Next draft' };
    } finally { s.api.send = original; w.setDraft(pane, ''); }
  }, command);
  await step('6', async ({ s, w, pane, open, go, file, until, unsent }) => {
    await open((await s.api.createSession({})).id);
    const original = s.api.send;
    const identity = w.draftIdentity(pane);
    let reject;
    s.api.send = () => new Promise((_, no) => reject = no);
    w.setDraft(pane, 'First note'); w.setComposerAttachments(identity, [file]);
    go(); await until(() => reject);
    w.setDraft(pane, 'Second note');
    reject(Error('Not possible here')); await until(() => unsent()[0]?.refused);
    s.api.send = original;
    return { 'the server says no: the reason stands at the message': document.querySelector(`[data-pane-id="${pane}"] .msg-why`)?.textContent === 'Not possible here' };
  });
  if (process.env.FX2_SHOTS) {
    const side = await p.eval(`fx.w.openPane({ type: 'chat', sessionId: fx.ids[1] }, fx.pane, 'right')`);
    await p.eval(`fx.w.focusPane(fx.pane)`);
    for (const [label, width, height, dpr, touch] of [
      ['fold', 750, 832, 2.625, true], ['cover', 344, 882, 2.625, true],
      ['phone', 412, 915, 2.625, true], ['tablet', 1316, 822, 2.25, true],
      ['windows', 1536, 816, 1.25, false], ['desktop', 1440, 900, 1, false],
    ]) {
      await p.viewport(width, height, touch, dpr);
      for (const theme of ['light', 'dark']) {
        await p.theme(theme);
        await p.eval('fx.frame()');
        await p.shot(`${SHOTS}/${process.env.FX2_SHOTS}-retry-${label}-${theme}.png`);
      }
    }
    await p.eval(`fx.w.closePane(${JSON.stringify(side)})`);
  }
  await step('6', async ({ s, w, pane, file, frame }) => {
    const original = s.api.send;
    let retry;
    try {
      const button = [...document.querySelectorAll(`[data-pane-id="${pane}"] .msg-user .msg-do`)].find(b => b.textContent.trim() === 'Retry');
      s.api.send = async (...args) => { retry = args; };
      button?.click(); await frame();
      return { 'retry preserves both submissions without mixing them': w.getDraft(pane) === 'Second note' && retry?.[1][0]?.text === 'First note' && retry?.[3][0]?.name === file.name };
    } finally { s.api.send = original; w.setDraft(pane, ''); }
  });
  await step('7', async ({ s, w, pane, hero, open, go, frame }) => {
    await hero();
    const original = { ...s.api }, created = await s.api.createSession({});
    let release;
    try {
      s.api.createSession = () => new Promise(r => release = r);
      s.api.send = async () => {};
      w.setDraft(pane, 'Start another conversation'); go();
      await open();
      const previous = w.workspace.panes[pane].content.sessionId;
      release(created); await frame(); await new Promise(r => setTimeout(r, 300));
      return { 'a late create cannot replace the chat now shown': w.workspace.panes[pane].content.sessionId === previous };
    } finally { Object.assign(s.api, original); }
  });
  await step('8', async ({ s, w, pane, ids, ta, open, go, frame, until }) => {
    await open();
    const other = w.openPane({ type: 'chat', sessionId: ids[1] }, pane, 'right');
    await s.ensureLoaded(ids[1]); await until(() => ta(other));
    const original = s.api.send;
    let release;
    try {
      s.api.send = () => new Promise(r => release = r);
      w.focusPane(pane); ta().focus(); w.setDraft(pane, 'Another note'); go();
      await until(() => release);
      w.focusPane(other); ta(other).focus();
      release(); await frame();
      return { 'a late acknowledgement leaves the other editor focused': document.activeElement === ta(other) };
    } finally { s.api.send = original; w.closePane(other); }
  });
  await step('9', async ({ s, backend, ids }) => {
    const id = ids[0], original = s.api.getSession;
    const before = s.historyPaging.pages.get(id);
    s.historyPaging.pages.set(id, { before: 100 });
    const asked = [], page = () => asked.find(a => a.page?.before_seq === 100);
    try {
      s.api.getSession = (_id, _since, page) => new Promise((_, no) => asked.push({ page, no }));
      const older = s.loadOlderHistory(id).catch(() => {});
      while (!page()) await new Promise(r => setTimeout(r, 10));
      const live = backend.status;
      backend.setStatus({ ...live, state: 'offline', error: 'Connection lost' });
      page().no(Error('Connection lost')); await older;
      const cleared = !s.state.sessions[id].loadingOlderHistory;
      // Reconnect must not need the lost flight's map entry to make the button usable.
      backend.setStatus(live);
      return { 'failed page releases its loading flag across a connection change': cleared && !s.state.sessions[id].loadingOlderHistory };
    } finally {
      s.api.getSession = original;
      for (const { no } of asked) no(Error('Connection lost')); // (Back again, the open chat was asked for too.)
      if (before) s.historyPaging.pages.set(id, before); else s.historyPaging.pages.delete(id);
    }
  });
  await step('10', async ({ w, file }) => {
    const id = w.openPane({ type: 'chat', sessionId: null });
    const identity = w.draftIdentity(id), prep = w.prepareAttachments(identity);
    w.stageAttachments(id, [file]);
    w.closePane(id);
    const freed = !w.composerAttachments(identity).length && !w.reloadWarning();
    prep.append(file); prep.finish();
    const stayedClosed = !w.composerAttachments(identity).length && !w.reloadWarning();
    w.discardPrivateDraft(identity);
    return { 'closing releases files and invalidates the decode token': freed && stayedClosed };
  });
  await step('11', async ({ s }) => {
    const info = await s.api.createSession({});
    s.upsertSession(info); s.setState('sessions', info.id, 'loaded', true);
    const content = [{ type: 'text', text: 'My pending note' }];
    s.setState('sessions', info.id, 'pending', [{ id: 'local', delivery: 'auto', at: Date.now(), content, files: [] }]);
    const entry = (seq, content) => s.applyEvent({ type: 'entry_added', session_id: info.id, entry: { kind: 'user', seq, ts: Date.now(), content } });
    entry(1, [{ type: 'text', text: 'Written on another device' }]);
    const retained = s.state.sessions[info.id].pending.length === 1;
    entry(2, content);
    return { 'unrelated entry does not eat the pending bubble': retained, 'matching echo still clears the bubble': s.state.sessions[info.id].pending.length === 0 };
  });
  await step('16–17', async () => {
    const { StreamRenderer } = await __mod('lib/mdstream.ts');
    const root = document.body.appendChild(document.createElement('div'));
    try {
      const r = new StreamRenderer(root);
      const line = 'Showing `[label](value`';
      r.update(line, false);
      const clean = root.querySelector('p')?.textContent === 'Showing [label](value';
      // Keep an actual prefix node, not a timing threshold. Include an astral character.
      const cjk = '這是一段文字𠀀'.repeat(200);
      r.update(cjk, false);
      const prefix = root.querySelector('p')?.firstChild;
      r.update(cjk + '更多文字', false);
      return { 'literal code span has no extra parenthesis': clean, 'long unspaced text retains prefix DOM and exact characters': prefix === root.querySelector('p')?.firstChild && root.querySelector('p')?.textContent === cjk + '更多文字' };
    } finally { root.remove(); }
  });
  await step('12', async ({ s, w, pane, ids, go, frame, until, open }) => {
    await open();
    const id = ids[0];
    const entry = s.state.sessions[id].entries.find(e => e.kind === 'user');
    const last = s.state.sessions[id].entries.at(-1).seq;
    for (let i = 1; i <= 45; i++) s.applyEvent({ type: 'entry_added', session_id: id, entry: { ...entry, seq: last + i } });
    const other = w.openPane({ type: 'chat', sessionId: id }, pane, 'right');
    const read = () => document.querySelector(`[data-pane-id="${other}"] .transcript`);
    await until(read); await frame();
    read().dispatchEvent(new WheelEvent('wheel', { deltaY: -1000, bubbles: true }));
    read().scrollTop = 0;
    w.focusPane(pane); await frame();
    const original = s.api.send;
    try {
      s.api.send = () => new Promise(() => {});
      w.setDraft(pane, 'Another question'); go(); await frame();
      return { 'the other view remains at the older messages': read().scrollTop < 15 && read().scrollHeight > read().clientHeight + 100 };
    } finally { s.api.send = original; w.closePane(other); }
  });
  await step('13', async ({ s, w, a, go, ta, until, frame }) => {
    const { dialog, setDialog } = await __mod('lib/ui.ts');
    const info = await s.api.createSession({ private: true });
    s.upsertSession(info); s.setState('sessions', info.id, 'loaded', true);
    const id = w.openPane({ type: 'chat', sessionId: info.id });
    await until(() => ta(id));
    ta(id).focus();
    w.setDraft(id, '/clear'); go(id);
    await until(dialog); // The first slash command can still be loading its module.
    const prompt = dialog();
    const asked = !!prompt?.title?.includes('private chat');
    if (prompt) { prompt.resolve(false); setDialog(null); }
    await until(() => !w.getDraft(id));
    const kept = w.workspace.panes[id].content.sessionId === info.id;
    w.closePane(id);
    return { 'cancel keeps the private chat in its tile': asked && kept };
  });
  await step('14', async ({ s, w, ids, until, frame }) => {
    const id = 'reading-board';
    const b = { id, session_id: ids[0], title: 'Reading list', by_user: true, version: 1, created_at: Date.now(), updated_at: Date.now(), content_ref: true, content: { type: 'markdown', markdown: '' } };
    const original = s.api.getBoard;
    let requests = 0;
    s.api.getBoard = async () => {
      if (++requests === 1) throw Error('Connection lost');
      return { ...b, content_ref: false, content: { type: 'markdown', markdown: 'Three books to read' } };
    };
    s.applyEvent({ type: 'board_updated', board: b });
    const idPane = w.openBoard(id, { beside: true });
    try {
      await until(() => requests > 0); await frame();
      const retry = [...document.querySelectorAll(`[data-pane-id="${idPane}"] button`)].find(btn => btn.textContent.trim() === 'Retry');
      retry?.click(); await frame();
      return { 'the visible board can reload the failed body': !!retry && requests === 2 && !s.state.boards[id].content_ref };
    } finally { s.api.getBoard = original; w.closePane(idPane); }
  });
  await p.viewport(344, 882, true, 2.625);
  await p.waitFor(`document.querySelector('.title-menu')`);
  await p.eval(`document.querySelector('.pane.focused .title-menu').click()`);
  const sheet = await p.eval(`!!document.querySelector('.popover.as-sheet')`);
  await p.viewport(750, 832, true, 2.625);
  await p.eval(`fx.frame()`);
  check(sheet && !await p.eval(`!!document.querySelector('.popover.as-sheet')`), 'an open sheet stops being a sheet when the device unfolds');
  // Start the sign-out check signed in on a fresh page, with no menu open.
  await p.close();
  p = await device();
  await p.viewport(1440, 900);
  await signIn(p, 'Sign-out recovery');
  await p.eval(`(${setup})()`);
  await step('sign out', async ({ s, w, pane, open, ta, until, frame, unsent, kept }, code) => {
    const { pairAndConnect } = await __mod('lib/app.ts'), { removeServer } = await __mod('lib/savedServers.ts');
    const refusedIn = await s.api.createSession({}), waitingIn = await s.api.createSession({});
    const original = s.api.send, rejects = [];
    const send = () => ta().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    const nothing = async () => !Object.values(s.state.sessions).some(s.unsent) && !Object.keys(s.state.starting).length && !/First note|Second note/.test(await kept() + document.body.innerText);
    try {
      s.api.send = () => new Promise((_, reject) => rejects.push(reject));
      await open(refusedIn.id);
      w.setDraft(pane, 'First note'); send(); await until(() => rejects.length === 1);
      rejects[0](Error('Not possible here'));
      await until(() => unsent().length === 1 && unsent()[0].refused);
      await open(waitingIn.id);
      w.setDraft(pane, 'Second note'); send(); await until(() => rejects.length === 2);
      const both = /First note[\s\S]*Second note|Second note[\s\S]*First note/.test(await kept());
      const id = w.draftIdentity(pane), stored = (text) => Object.values(localStorage).some((v) => v.includes(text));
      w.setDraft(pane, 'Half a thought'); w.stageAttachments(pane, [{ id: 'half', kind: 'text', name: 'half.txt', text: 'half', size: 4 }]);
      await until(() => stored('Half a thought'));
      await removeServer(w.workspaceServer());
      await until(() => !Object.values(s.state.sessions).some(s.unsent));
      await new Promise(r => setTimeout(r, 200));
      const purged = await nothing(), left = stored('Half a thought') || !!w.getDraft(pane, id) || w.draftBackup().includes('half');
      await pairAndConnect({ name: 'Test server', deviceName: 'Test browser', code, endpoints: [], headers: {} });
      rejects[1](Error('Connection lost')); await frame(); await new Promise(r => setTimeout(r, 200));
      const late = await nothing() && !w.getDraft(pane, id);
      w.setDraft(pane, 'A thought to keep');
      await until(() => stored('A thought to keep'));
      await removeServer(w.workspaceServer(), true);
      await new Promise(r => setTimeout(r, 600));
      return { 'what is not sent is kept while signed in': both, 'sign out discards it, on the page and on the device': purged,
        'and what was only begun': !left, 'late failed send cannot reappear after pairing again': late, 'pairing again keeps what was begun': stored('A thought to keep') };
    } finally { s.api.send = original; }
  }, '123456');
  await p.close();
  finish();
});
