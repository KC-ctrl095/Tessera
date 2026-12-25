// Clutter acceptance. Only disposable mock data, no production or OS notifications.
import { APP, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

// A row inside a closed group is laid out when asked, but not drawn (checkVisibility).
const visible = selector => `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && e.checkVisibility() && e.getBoundingClientRect().height > 0; })()`;
run(async () => {
  await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
  const peer = await wsClient('Clutter fixtures');
  const rpc = async (method, params) => { const r = await peer.rpc(method, params); if (r.error) throw new Error(JSON.stringify(r.error)); return r.result; };
  const owner = await rpc('save_note', { title: 'My packing list', content: 'Things I want to remember.' });
  const agent = await rpc('mock_note_seed', { title: 'Fresh agent reference', content: 'Some reference worth keeping.' });
  const old = await rpc('mock_note_seed', { title: 'Old agent reference', days: 75, content: 'Keep this information and its links.' });
  const quiet = await rpc('mock_note_seed', { title: 'Last week’s agent reference', days: 6, content: 'From another day.' });
  const edited = await rpc('mock_note_seed', { title: 'Owner adopted this', content: 'First draft.' });
  await rpc('save_note', { id: edited.id, title: edited.title, content: 'Owner edited draft.', base_version: edited.version });
  const p = await device(); await signIn(p, 'Clutter owner');
  // Archive and Tidy up are in the one menu beside the number of notes.
  const tidyUp = async () => { await p.click('.notes-list .nl-more'); await p.clickText('.menu [role="menuitem"]', 'Tidy up'); };
  await p.waitFor(`document.querySelector('.workspace')`, 15000);
  await p.eval(`__mod('components/Sidebar.tsx').then(m => m.showSidebarTab('notes'))`);
  await p.waitFor(`document.querySelector('.notes-list')`);
  check(await p.eval(visible(`.nrow[data-note="${owner.id}"]`)), 'owner notes appear immediately');
  check(await p.eval(visible(`.nrow[data-note="${edited.id}"]`)), 'owner-edited agent notes count as the owner’s');
  check(await p.eval(`!document.querySelector('.note-agent-group').open`), 'Made by agents starts collapsed');
  check(!await p.eval(visible(`.nrow[data-note="${quiet.id}"]`)), 'older agent notes do not fill the owner list');
  check(await p.eval(visible(`.nrow[data-note="${agent.id}"] .nrow-by`)), 'what an agent made today stands there, with whose it is');
  const more = [];
  for (const n of [1, 2, 3]) more.push(await rpc('mock_note_seed', { title: `Agent reference ${n}`, content: 'One of several.' }));
  await p.waitFor(visible(`.nrow[data-note="${more[2].id}"]`));
  const top = await p.eval(`[...document.querySelectorAll('.notes-list > .srows > .nrow')].filter((r) => r.querySelector('.nrow-by')).map((r) => r.dataset.note)`);
  check(top.length === 3 && more.every((n) => top.includes(n.id)), 'the last three of them, so that they do not fill it either', top);
  check((await rpc('list_notes')).find(n => n.id === old.id).archived, 'unused agent note moves to Archive, never deleted');
  // The one search field is the list's own.
  const find = words => p.eval(`(() => { const i = document.querySelector('.sidebar .sb-search input'); i.value = ${JSON.stringify(words)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await find('Old agent');
  await p.waitFor(visible(`.nrow[data-note="${old.id}"] .note-restore`));
  await p.click(`.nrow[data-note="${old.id}"] .note-restore`);
  const back = async () => !(await rpc('list_notes')).find(n => n.id === old.id).archived;
  for (let i = 0; i < 40 && !await back(); i++) await sleep(100);
  check(await back(), 'search includes Archive with one-tap Restore');
  await find('');
  await p.waitFor(`document.querySelector('.notes-list')`);
  const stale = await rpc('mock_note_seed', { title: 'Stale agent reference', days: 45, content: 'A quiet reference not opened recently.' });
  const text = 'one two three four five six seven eight nine ten eleven twelve';
  const a = await rpc('mock_note_seed', { title: 'Camera setup checklist', content: text });
  const b = await rpc('mock_note_seed', { title: 'Camera setup checklist', content: text + ' thirteen' });
  await tidyUp();
  await p.waitFor(`document.querySelector('.note-tidy')`);
  check(await p.eval(`document.querySelector('.note-tidy').textContent.includes('Merge') && document.querySelector('.note-tidy').textContent.includes('Stale agent reference')`), 'one tap proposes both conservative merges and stale archives');
  await p.clickText('.note-tidy button', 'Cancel');
  check(!(await rpc('list_notes')).find(n => n.id === stale.id).archived, 'Cancel applies nothing');
  await tidyUp();
  await p.waitFor(`document.querySelector('.note-tidy')`);
  await p.clickText('.note-tidy button', 'Confirm tidy up');
  await p.waitFor(`!document.querySelector('.note-tidy')`);
  const notes = await rpc('list_notes');
  check(notes.find(n => n.id === stale.id).archived && [a,b].filter(n => notes.find(x => x.id === n.id).archived).length === 1, 'only a confirmed proposal archives stale and merged originals');
  check([a,b].some(n => notes.find(x => x.id === n.id).by_user), 'confirmed merged reference belongs to the owner');
  check(notes.length >= 7, 'tidying never deletes a note or its stable id');
  for (const [name,w,h] of [['desktop',1440,900],['phone',390,844],['cover',344,882],['fold',880,1000]]) {
    await p.viewport(w,h,w < 1000,w < 1000 ? 2 : 1);
    // On phones, also an unfolded one, the list is in the side drawer.
    await p.eval(`__mod('components/Sidebar.tsx').then(m => m.revealSidebarTab('notes'))`);
    await p.waitFor(`document.querySelector('.notes-list')`);
    for (const theme of ['light','dark']) {
      await p.theme(theme); await sleep(150);
      const list = await p.eval(`(() => {
        const e = [...document.querySelectorAll('.notes-list')].find(e => e.checkVisibility() && e.getBoundingClientRect().left >= 0), left = (n) => { const r = document.createRange(); r.selectNodeContents(n); return Math.round(r.getBoundingClientRect().left); };
        const finger = matchMedia('(pointer: coarse)').matches ? 44 : 24;
        return {
          fits: e.scrollWidth <= e.clientWidth + 1,
          low: [...e.querySelectorAll('.nl-more, .srow-more, .note-restore')].filter(b => b.getClientRects().length && b.getBoundingClientRect().height < finger).length,
          rows: [...new Set([...e.querySelectorAll('.nrow')].filter(r => r.checkVisibility() && r.getClientRects().length).map(r => Math.round(r.getBoundingClientRect().height)))],
          edges: [...new Set([...e.querySelectorAll('.sb-panel-count, .nrow-title, .nrow-preview, .note-agent-group > summary')].filter(n => n.checkVisibility() && n.getClientRects().length).map(left))],
          fields: [...document.querySelectorAll('.sidebar input')].filter(n => n.getClientRects().length && n.getBoundingClientRect().left >= 0).length,
        };
      })()`);
      check(list.fits && !list.low, `${name} ${theme} notes fit and controls are big enough for ${name === 'desktop' ? 'a pointer' : 'a finger'}`, list);
      check(list.rows.length === 1 && list.rows[0] <= 50, `${name} ${theme} every note takes two lines`, list);
      check(list.edges.length === 1, `${name} ${theme} the number of notes, names, previews and groups share one left edge`, list);
      check(list.fields === 1, `${name} ${theme} one field searches, the list's own`, list);
      await p.shot(`${SHOTS}/clutter-notes-${name}-${theme}.png`);
    }
  }
  const job = await rpc('mock_inbox', { add: { title: 'Routine monitor', kind: 'job', source: 'job', source_key: 'job_clutter', urgent: true } });
  const finished = await rpc('mock_inbox', { add: { title: 'Finished reply', kind: 'finished', source: 'chat' } });
  const approval = await rpc('mock_inbox', { add: { title: 'Please approve', kind: 'approval', source: 'job', source_key: 'job_clutter' } });
  const requested = await rpc('mock_inbox', { add: { title: 'Explicitly requested alert', source: 'bot', source_key: 'bot_result', alert_reason: 'requested' } });
  check(job.level === 'digest' && !job.urgent && finished.level === 'digest', 'routine urgent checks and finished replies never page');
  check(approval.level === 'page' && requested.level === 'page', 'action-needed and explicitly requested results still page');
  await p.eval(`__mod('lib/notificationInbox.ts').then(async m => { await m.refreshInbox(); m.setInboxOpen(true); })`);
  await p.waitFor(`document.querySelector('.notification-inbox')`);
  const option = async (label) => {
    await p.click(`[data-notification="${job.id}"] .inbox-more`);
    await p.waitFor(`document.querySelector('.menu-pop .menu-item')`);
    const said = await p.eval(`document.querySelector('.menu-pop').textContent`);
    await p.clickText('.menu-pop .menu-item', label);
    return said;
  };
  const rules = async (n) => { for (let i = 0; i < 50 && (await rpc('get_notification_policy')).sources.length !== n; i++) await sleep(100); };
  check((await option('Mute')).includes('Scheduled work waits for the summary unless you asked for an alert.'), 'its … says plainly why it came');
  await rules(1);
  const muted = await rpc('mock_inbox', { add: { title: 'Another routine check', kind: 'job', source: 'job', source_key: 'job_clutter' } });
  const need = await rpc('mock_inbox', { add: { title: 'New approval', kind: 'approval', source: 'job', source_key: 'job_clutter' } });
  check(muted.level === 'silent' && need.level === 'silent', 'Mute quiets everything from it, approvals too');
  await option('Unmute');
  await rules(0);
  const undone = await rpc('mock_inbox', { add: { title: 'Restored default', kind: 'job', source: 'job', source_key: 'job_clutter' } });
  check(undone.level === 'digest', 'Unmute restores the defaults without alerting for what came meanwhile');
  for (const [name,w,h] of [['desktop',1440,900],['phone',390,844],['cover',344,882],['fold',880,1000]]) {
    await p.viewport(w,h,w < 1000,w < 1000 ? 2 : 1);
    // The panel settles at its new size (it may move in again) before it is measured.
    await sleep(500);
    for (const theme of ['light','dark']) {
      await p.theme(theme); await sleep(150);
      check(await p.eval(`(() => { const e = document.querySelector('.inbox-content'); const buttons = [...document.querySelectorAll('.inbox-more')]; return e.scrollWidth <= e.clientWidth + 1 && buttons.length > 0 && buttons.every(b => b.getBoundingClientRect().height >= 44); })()`), `${name} ${theme} the list fits and every … is 44px`);
      await p.shot(`${SHOTS}/clutter-inbox-${name}-${theme}.png`);
    }
  }
  await peer.close(); await p.close(); await finish();
});
