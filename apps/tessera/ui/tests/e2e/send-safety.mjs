import { SHOTS, check, device, finish, mock, run, signIn } from './cdp.mjs';

run(async () => {
  await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
  const p = await device(); await signIn(p, 'Send safety');
  await p.eval(`(async () => {
    const [s, w, { backend }] = await Promise.all(['lib/store.ts', 'lib/workspace.ts', 'lib/backend.ts'].map(__mod));
    const pane = w.workspace.focused(), words = 'Please check the reading list.';
    const key = 'tessera.drafts.v2';
    const stored = () => JSON.parse(localStorage.getItem(key) || '{}');
    const box = () => document.querySelector('[data-pane-id="' + pane + '"] .composer textarea');
    const call = () => document.querySelector('[data-pane-id="' + pane + '"] [aria-label="Start voice conversation"]');
    window.SpeechRecognition = class {
      static async available() { return 'available'; }
      start() { window.recognizer = this; }
      abort() {}
    };
    window.speechSynthesis.getVoices = () => [{ localService: true, lang: 'en-US', name: 'Offline test voice (Natural)' }];
    const speak = () => recognizer.onresult({ results: [{ 0: { transcript: words }, isFinal: true }] });
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    /** What stands in this tile as a message of mine that never went, and why. */
    const unsent = () => [...document.querySelectorAll('[data-pane-id="' + pane + '"] .item.unsent')].map(m => [m.querySelector('.bubble-text').textContent, m.querySelector('.msg-why')?.textContent]);
    window.fx = { s, w, backend, pane, words, key, stored, box, call, speak, frame, unsent };
    const existing = await s.api.createSession({});
    w.openSession(existing.id, { pane });
  })()`);
  await p.waitFor('!!fx.call() && !!fx.box()');
  await p.eval(`fx.s.api.send = async () => { throw Error('Connection lost'); }; fx.call().click()`);
  await p.waitFor('!!window.recognizer && !!document.querySelector(".voice-status[data-phase=listening]")');
  await p.eval('fx.speak()');
  await p.waitFor('fx.unsent()[0]?.[1]');
  await p.eval('new Promise(r => setTimeout(r, 500))');
  check(await p.eval(`!fx.box().value && !fx.w.getDraft(fx.pane) && !Object.values(fx.stored()).some(d => d.text === fx.words)`), 'A voice send that failed stays out of the editor and saved drafts');
  check(await p.eval(`JSON.stringify(fx.unsent()) === JSON.stringify([[fx.words, 'Connection lost']])`), 'It is a message in the chat, once, and says why it did not go', await p.eval('fx.unsent()'));
  if (process.env.S5_SHOTS) {
    const other = await p.eval(`fx.w.splitPane('right', fx.pane)`);
    await p.eval('fx.w.focusPane(fx.pane)');
    for (const [label, width, height, dpr, touch] of [
      ['fold', 750, 832, 2.625, true], ['cover', 344, 882, 2.625, true],
      ['phone', 412, 915, 2.625, true], ['tablet', 1316, 822, 2.25, true],
      ['windows', 1536, 816, 1.25, false], ['desktop', 1440, 900, 1, false],
    ]) {
      await p.viewport(width, height, touch, dpr);
      for (const theme of ['light', 'dark']) {
        await p.theme(theme); await p.eval('fx.frame()');
        check(await p.eval('document.documentElement.scrollWidth <= innerWidth && !!fx.box()'), `Recovery fits ${label} ${theme}`);
        await p.shot(`${SHOTS}/${process.env.S5_SHOTS}-voice-recovery-${label}-${theme}.png`);
      }
    }
    await p.eval(`fx.w.closePane(${JSON.stringify(other)})`);
  }
  await p.eval(`(() => {
    const { s, w, pane, box } = fx;
    [...document.querySelectorAll('[data-pane-id="' + pane + '"] .msg-do')].find(b => b.textContent === 'Remove').click();
    w.setDraft(pane, 'Save this reading list.');
    window.sent = 0; s.api.send = async () => { sent++; };
    window.go = () => box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await p.waitFor(`fx.stored()[fx.w.draftIdentity(fx.pane)]?.text === 'Save this reading list.'`);
  // A store that keeps its old copy whatever is asked of it: neither a write nor a removal takes.
  const storage = await p.eval(`(async () => {
    const set = Storage.prototype.setItem, remove = Storage.prototype.removeItem;
    Storage.prototype.setItem = function (k, v) { if (k !== fx.key) set.call(this, k, v); };
    Storage.prototype.removeItem = function (k) { if (k !== fx.key) remove.call(this, k); };
    try {
      go(); await fx.frame();
      return [sent === 0, fx.box().value === 'Save this reading list.', document.body.innerText.includes('saved draft')];
    } finally { Storage.prototype.setItem = set; Storage.prototype.removeItem = remove; }
  })()`);
  check(storage.every(Boolean), 'If the store keeps the old draft, Send stops and explains why', storage);
  // A store that only refuses writes (full): the saved copy is dropped whole, and the message goes.
  const full = await p.eval(`(async () => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { if (k === fx.key) throw new DOMException('full', 'QuotaExceededError'); set.call(this, k, v); };
    try {
      go(); await fx.frame();
      return [sent === 1, fx.box().value === '', localStorage.getItem(fx.key) === null];
    } finally { Storage.prototype.setItem = set; }
  })()`);
  check(full.every(Boolean), 'A full store does not block Send: the saved copy is dropped and the message goes', full);
  check(await p.eval(`(async () => {
    const id = fx.w.draftIdentity(fx.pane);
    let removed = false;
    fx.s.api.send = async () => { removed = !(id in fx.stored()); };
    fx.w.setDraft(fx.pane, 'Save this reading list.');
    go(); await fx.frame(); return removed;
  })()`), 'The saved draft is absent when Send is called');

  await p.eval(`(async () => {
    const { s, w, pane } = fx;
    const next = await s.api.createSession({});
    fx.next = next;
    w.newChat({ pane });
    fx.other = w.splitPane('right', pane);
    w.setLayoutKind('monocle'); w.focusPane(pane);
    window.recognizer = undefined; window.sent = 0;
    s.api.createSession = () => new Promise(resolve => { window.created = () => resolve(next); });
    // Like the real one, it asks whether the talk still goes on before anything leaves.
    s.api.send = async (...request) => { request[6]?.(); sent++; };
    await fx.frame(); fx.call().click();
  })()`);
  await p.waitFor('!!window.recognizer && !!document.querySelector(".voice-status[data-phase=listening]")');
  await p.eval('fx.speak()'); await p.waitFor('!!window.created');
  await p.eval('fx.w.focusPane(fx.other)');
  await p.waitFor('!document.querySelector(".voice-status")');
  await p.eval('created()');
  await p.waitFor('fx.w.workspace.panes[fx.pane].content.sessionId === fx.next.id');
  await p.eval('fx.w.focusPane(fx.pane); fx.frame()');
  await p.waitFor('fx.unsent()[0]?.[1]', 3000).catch(() => {});
  check(await p.eval('sent === 0 && !fx.box().value && fx.unsent().length === 1 && fx.unsent()[0][0] === fx.words && /^Voice ended/.test(fx.unsent()[0][1]) && !document.querySelector(".voice-status")'), 'Words stay unsent in their own new chat after the tile leaves', await p.eval('({ sent, draft: !!fx.box().value, unsent: fx.unsent() })'));
  await p.close();

  const files = await device(); await signIn(files, 'File destination');
  const results = await files.eval(`(async () => {
    const [s, w, { backend }, notes, web, knowledge, shared] = await Promise.all([
      'lib/store.ts', 'lib/workspace.ts', 'lib/backend.ts', 'lib/noteAssets.ts', 'lib/browserView.ts', 'components/bot/Knowledge.tsx', 'lib/fileNote.ts',
    ].map(__mod));
    await __mod('lib/imageAttachment.ts');
    const initial = { ...s.state.conn }, first = w.workspaceServer();
    const switchTo = (id) => { w.loadWorkspace(id); s.setState('conn', { ...initial, serverId: id }); };
    const original = backend.call;
    let seen, drop;
    backend.call = async function (req, signal, guard) {
      if (!['put_note_asset', 'browser_choose_files', 'browser_upload', 'save_note', 'read_shared_file'].includes(req.method)) return original.apply(this, arguments);
      guard?.();
      seen.push([s.state.conn.serverId, req.params.action?.type || req.method]);
      if (req.method === 'read_shared_file') {
        switchTo('other');
        return { data: btoa('Reading list'), size: 12, eof: true };
      }
      if (drop) { drop = false; throw Object.assign(Error('Connection lost'), { code: 'transport' }); }
      if (req.method === 'save_note') return { id: 'note', title: 'Reading list' };
      return { mime: 'image/png', name: '1234567890abcdef.png', upload: 'upload', received: 1 };
    };
    const picture = () => new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0))], 'cover.png', { type: 'image/png' });
    const text = () => new File(['Reading list'], 'list.txt', { type: 'text/plain' });
    const out = {};
    const until = async (ready, message) => {
      for (let i = 0; !ready() && i < 500; i++) await new Promise(r => setTimeout(r, 10));
      if (!ready()) throw Error(message);
    };
    const race = async (label, work, then, allowed = []) => {
      seen = [];
      let pending = work().then(value => !value?.length && Array.isArray(value), e => /server changed/i.test(e.message));
      await then();
      const stopped = await pending;
      out[label] = stopped && JSON.stringify(seen) === JSON.stringify(allowed);
      switchTo(first);
    };
    try {
      const Image = window.Image;
      let release;
      window.Image = class { set src(_) { release = () => this.onerror(); } };
      try {
        await race('Picture conversion keeps the first server', () => notes.uploadPicture(picture()), async () => {
          await until(() => release, 'Picture decode did not start');
          switchTo('other'); release();
        });
      }
      finally { window.Image = Image; }
      drop = true;
      await race('Picture retry never follows another server', () => notes.uploadPicture(picture()), async () => {
        await until(() => !drop, 'Picture upload did not start');
        switchTo('other');
      }, [[first, 'put_note_asset']]);
      drop = true; seen = [];
      await notes.uploadPicture(picture());
      out['Picture can retry on the same server'] = seen.length === 2 && seen.every(([id]) => id === first);
      const read = text(); read.arrayBuffer = async () => { switchTo('other'); return new ArrayBuffer(1); };
      await race('Small web file cannot follow a switch during read', () => web.chooseFiles('board', 'page', [read]), () => {});
      const large = new File([new Uint8Array(5 << 20)], 'chapter.txt');
      large.slice = () => ({ arrayBuffer: async () => { switchTo('other'); return new ArrayBuffer(1); } });
      await race('Chunked web file never sends a late chunk or cancel to another server', () => web.chooseFiles('board', 'page', [large]), () => {}, [[first, 'start']]);
      const oldLogin = text(); oldLogin.arrayBuffer = async () => { w.retireSignIn(); return new ArrayBuffer(1); };
      await race('Web file cannot follow another login with the same server ID', () => web.chooseFiles('board', 'page', [oldLogin]), () => {});
      const imported = text(); imported.text = async () => { switchTo('other'); return 'Reading list'; };
      await race('Imported note text keeps the first server', () => knowledge.notesFromFiles([imported]), () => {});
      seen = [];
      await shared.saveAsNote({ id: 'file', name: 'list.txt', size: 12 });
      out['A shared file cannot become a note on a different server'] = JSON.stringify(seen) === JSON.stringify([[first, 'read_shared_file']]);
      switchTo(first);
    } finally { backend.call = original; }
    return out;
  })()`);
  for (const [name, ok] of Object.entries(results)) check(ok, name);
  await files.close();
  finish();
});
