// Clutter acceptance. Only disposable mock data, no production or OS notifications.
import { APP, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

// Seen by the owner: a row inside a closed group is laid out when asked, but not drawn (checkVisibility).
const visible = selector => `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && e.checkVisibility() && e.getBoundingClientRect().height > 0; })()`;
run(async () => {
  await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
  const peer = await wsClient('Clutter fixtures');
  const rpc = async (method, params) => { const r = await peer.rpc(method, params); if (r.error) throw new Error(JSON.stringify(r.error)); return r.result; };
  const owner = await rpc('save_note', { title: 'My packing list', content: 'Things I want to remember.' });
  const agent = await rpc('mock_note_seed', { title: 'Fresh agent reference', content: 'Some reference worth keeping.' });
  const old = await rpc('mock_note_seed', { title: 'Old agent reference', days: 75, content: 'Keep this information and its links.' });
  const edited = await rpc('mock_note_seed', { title: 'Owner adopted this', content: 'First draft.' });
  await rpc('save_note', { id: edited.id, title: edited.title, content: 'Owner edited draft.', base_version: edited.version });
  const p = await device(); await signIn(p, 'Clutter owner');
  await p.waitFor(`document.querySelector('.workspace')`, 15000);
  await p.eval(`__mod('components/Sidebar.tsx').then(m => m.showSidebarTab('notes'))`);
  await p.waitFor(`document.querySelector('.notes-list')`);
  check(await p.eval(visible(`.nrow[data-note="${owner.id}"]`)), 'owner notes appear immediately');
  check(await p.eval(visible(`.nrow[data-note="${edited.id}"]`)), 'owner-edited agent notes count as the owner’s');
  check(await p.eval(`!document.querySelector('.note-agent-group').open`), 'Made by agents starts collapsed');
  check(!await p.eval(visible(`.nrow[data-note="${agent.id}"]`)), 'fresh agent notes do not fill the owner list');
  check((await rpc('list_notes')).find(n => n.id === old.id).archived, 'unused agent note moves to Archive, never deleted');
  await p.eval(`(() => { const i = document.querySelector('[aria-label="Search notes including Archive"]'); i.value = 'Old agent'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await p.waitFor(visible(`.nrow[data-note="${old.id}"] .note-restore`));
  await p.click(`.nrow[data-note="${old.id}"] .note-restore`);
  check(!(await rpc('list_notes')).find(n => n.id === old.id).archived, 'search includes Archive with one-tap Restore');
  await p.eval(`(() => { const i = document.querySelector('[aria-label="Search notes including Archive"]'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const stale = await rpc('mock_note_seed', { title: 'Stale agent reference', days: 45, content: 'A quiet reference not opened recently.' });
  const text = 'one two three four five six seven eight nine ten eleven twelve';
  const a = await rpc('mock_note_seed', { title: 'Camera setup checklist', content: text });
  const b = await rpc('mock_note_seed', { title: 'Camera setup checklist', content: text + ' thirteen' });
  await p.clickText('.note-library-tools button', 'Tidy up');
  await p.waitFor(`document.querySelector('.note-tidy')`);
  check(await p.eval(`document.querySelector('.note-tidy').textContent.includes('Merge') && document.querySelector('.note-tidy').textContent.includes('Stale agent reference')`), 'one tap proposes both conservative merges and stale archives');
  await p.clickText('.note-tidy button', 'Cancel');
  check(!(await rpc('list_notes')).find(n => n.id === stale.id).archived, 'Cancel applies nothing');
  await p.clickText('.note-library-tools button', 'Tidy up');
  await p.waitFor(`document.querySelector('.note-tidy')`);
  await p.clickText('.note-tidy button', 'Confirm tidy up');
  await p.waitFor(`!document.querySelector('.note-tidy')`);
  const notes = await rpc('list_notes');
  check(notes.find(n => n.id === stale.id).archived && [a,b].filter(n => notes.find(x => x.id === n.id).archived).length === 1, 'only a confirmed proposal archives stale and merged originals');
  check([a,b].some(n => notes.find(x => x.id === n.id).by_user), 'confirmed merged reference belongs to the owner');
  check(notes.length >= 7, 'tidying never deletes a note or its stable id');
  for (const [name,w,h] of [['desktop',1440,900],['phone',390,844],['cover',344,882],['fold',880,1000]]) {
    await p.viewport(w,h,w < 1000,w < 1000 ? 2 : 1);
    // On phones and the Fold the list is in the side drawer.
    await p.eval(`__mod('components/Sidebar.tsx').then(m => m.revealSidebarTab('notes'))`);
    await p.waitFor(`document.querySelector('.notes-list')`);
    for (const theme of ['light','dark']) {
      await p.theme(theme); await sleep(150);
      check(await p.eval(`(() => { const e = document.querySelector('.notes-list'); return e.scrollWidth <= e.clientWidth + 1 && [...e.querySelectorAll('.note-library-tools button')].every(b => b.getBoundingClientRect().height >= 44); })()`), `${name} ${theme} notes fit and controls are 44px`);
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
  await p.click(`[data-notification="${job.id}"] .inbox-why summary`);
  check(await p.eval(`document.querySelector('[data-notification="${job.id}"] .inbox-why').textContent.includes('digest unless you asked')`), 'Why you got this explains the default plainly');
  await p.clickText(`[data-notification="${job.id}"] button`, 'Fewer like this');
  await p.waitFor(`document.querySelector('.inbox-undo')`);
  const muted = await rpc('mock_inbox', { add: { title: 'Another routine check', kind: 'job', source: 'job', source_key: 'job_clutter' } });
  const need = await rpc('mock_inbox', { add: { title: 'New approval', kind: 'approval', source: 'job', source_key: 'job_clutter' } });
  check(muted.level === 'silent' && need.level === 'page', 'Fewer like this mutes that kind, not its approvals');
  await p.clickText('.inbox-undo button', 'Undo');
  await p.waitFor(`!document.querySelector('.inbox-undo')`);
  const undone = await rpc('mock_inbox', { add: { title: 'Restored default', kind: 'job', source: 'job', source_key: 'job_clutter' } });
  check(undone.level === 'digest', 'Undo restores defaults without replaying pages');
  for (const [name,w,h] of [['desktop',1440,900],['phone',390,844],['cover',344,882],['fold',880,1000]]) {
    await p.viewport(w,h,w < 1000,w < 1000 ? 2 : 1);
    // The panel settles at its new size (it may move in again) before it is measured.
    await sleep(500);
    for (const theme of ['light','dark']) {
      await p.theme(theme); await sleep(150);
      check(await p.eval(`(() => { const e = document.querySelector('.inbox-content'); return e.scrollWidth <= e.clientWidth + 1 && [...document.querySelectorAll('.inbox-source-actions button')].every(b => b.getBoundingClientRect().height >= 44); })()`), `${name} ${theme} inbox fits and Fewer like this is 44px`);
      await p.shot(`${SHOTS}/clutter-inbox-${name}-${theme}.png`);
    }
  }
  await peer.close(); await p.close(); await finish();
});
