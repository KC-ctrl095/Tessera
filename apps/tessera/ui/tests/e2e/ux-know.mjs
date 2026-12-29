import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const q = JSON.stringify;
const el = s => `document.querySelector(${q(s)})`;
const sid = 'ses_7d3a91e5c4b2';
const markdown = '# Field guide\n\nA copy for the project.\n';
const menu = '.ux-know-menu .menu-item';
const noteMenu = '.pane.focused [aria-label="Note options"]';
const access = '.ux-know-access';
const toggle = `${access} [role="switch"]`;
const input = (p, selector, value) => p.eval(`(() => { const t = ${el(selector)}; t.value = ${q(value)}; t.dispatchEvent(new Event('input',{bubbles:true})); })()`);
const personal = '.profile-shelf[data-shelf="personal"]';
/** On a phone a new tile slides in: what is pressed in it has stopped moving first. */
const still = (p, s) => p.waitFor(`new Promise(done => { const x = () => ${el(s)}?.getBoundingClientRect().x, was = x(); setTimeout(() => done(was >= 0 && was < innerWidth && x() === was), 120); })`);
const call = (p, module, code) => p.eval(`__mod(${q(module)}).then(m => { ${code} })`);

run(async () => {
  for (const [w, h] of [[344, 882], [412, 915], [750, 832], [840, 920], [1440, 900]]) for (const theme of ['dark', 'light']) {
    const tag = `${w}-${theme}`;
    await mock('/__mock/reset');
    const peer = await wsClient('Knowledge fixtures');
    const rpc = async (method, params) => {
      const r = await peer.rpc(method, params);
      if (r.error) throw new Error(JSON.stringify(r.error));
      return r.result;
    };
    const n = await rpc('save_note', { title: 'Field notes', content: '# Trail\n\nPack some water.\n', session_id: sid });
    await rpc('set_note_agents', { id: n.id, keep_from_agents: true });
    const bot = (await rpc('list_bots'))[0];
    const mem = await rpc('get_memory');
    await rpc('set_memory', { target: 'user', content: 'Prefers short answers.\n§\nUses metric units.' });
    await rpc('set_memory', { target: 'personal', content: 'Takes piano lessons.\n§\nVisits family on Sundays.' });
    const f = await rpc('mock_share', { session_id: sid, name: 'Field guide.md', text: markdown });
    const p = await device();
    const shot = async (name, selector) => {
      if (selector) await p.eval(`${el(selector)}.scrollIntoView({block:'start',behavior:'instant'})`);
      await p.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:1, y:1});
      await p.eval('document.fonts.ready.then(() => true)');
      await sleep(300);
      await p.shot(`${SHOTS}/${name}-${tag}.png`);
    };
    const menuShot = async (name, anchor) => {
      await shot(name);
      const geometry = await p.eval(`(() => {
        const pop = ${el('.ux-know-menu')}, r = pop.getBoundingClientRect();
        const pane = ${el(anchor)}.closest('.pane')?.getBoundingClientRect();
        // (There is one in every gap of the row. The one between the two on screen is the handle.)
        const grip = ${el('.dual-handle .dual-grip')}?.getBoundingClientRect();
        const heights = [...pop.querySelectorAll('.menu-item')].map(b => b.offsetHeight);
        return { width:r.width, sheet:pop.classList.contains('as-sheet'), pitch:Math.min(...heights),
          fits:[pop, ...pop.querySelectorAll('.menu-item,.menu-label,.menu-desc')].every(e => e.scrollWidth <= e.clientWidth + 1),
          inset:pane && Math.min(r.left-pane.left, pane.right-r.right),
          grip:grip?.width && document.elementFromPoint(grip.x+grip.width/2,grip.y+grip.height/2)?.closest('.dual-handle') != null };
      })()`);
      const { width, sheet, pitch, fits, inset, grip } = geometry;
      const expectSheet = w < 640 && name !== 'file-card-menu';
      check(fits && (w < 1000 ? pitch >= 44 : pitch === 30) && sheet === expectSheet && (sheet ? width === w : width <= 260), `${tag}: ${name} fits at ${width}px with ${pitch}px rows`, geometry);
      if (w === 750 && name !== 'note-library-menu') {
        // The browser places things in 64ths of a pixel.
        check(grip && inset >= 8 - 1 / 64, `${tag}: ${name} has ${inset}px inset and leaves the split grip usable`, geometry);
      }
    };
    try {
      await p.viewport(w,h,w < 1000,w === 750 ? 2.625 : w < 1000 ? 2 : 1);
      await signIn(p, `Knowledge ${tag}`);
      await p.theme(theme);
      // A migrated profile response and a granted bot as sent by the real server.
      // The stock mock neither seeds pending entries nor preserves bot knowledge on save.
      await call(p, 'lib/store.ts', `const get = m.api.getMemory; m.api.getMemory = async () => ({ ...await get(), pending_sort: 2 });
        m.applyEvent({type:'bot_updated', bot: ${q({...bot, knowledge: [n.id]})}})`);
      await call(p, 'lib/ui.ts', "m.openSettings('memory')");
      await p.waitFor(el(`${personal} .disclosure`), 15000);
      check(await p.eval(`!${el('.mem-text')} && !${el('.skill-list')} && ${el(`${personal} [role="status"]`)}?.textContent === '2 older entries are still waiting to be sorted here.'`), `${tag}: the lists first, with confirmed pending count`);
      await shot('memory');
      const text = '.ux-know-editor textarea';
      await p.click(`${personal} .disclosure`);
      await p.clickText(`${personal} button`, 'Edit as text');
      await p.waitFor(el(text));
      await shot('memory-edit');
      await input(p, text, 'x'.repeat(mem.user_limit + 12));
      check(await p.eval(`${el('.ux-know-editor [role="status"]')}?.textContent.includes('at least 12 characters') && ${el('.ux-know-editor .btn-primary')}?.disabled`), `${tag}: oversized draft says how much to shorten and cannot save`);
      const layers = `__mod('components/primitives.tsx').then((m) => m.openLayers().length)`, editorBack = await p.eval(layers);
      if (w < 1000) await p.eval('history.back()'); else await p.key('Escape');
      const discard = '.ux-know-discard';
      await p.waitFor(`${el(discard)}?.textContent.includes('Your saved memory will stay as it was.')`);
      await p.clickText(`${discard} button`, 'Keep editing');
      await p.waitFor(`!${el(discard)}`);
      if (w < 1000) await p.waitFor(`${layers}.then((n) => n === ${editorBack})`);
      check(await p.eval(`${el(text)}?.value.length === ${mem.user_limit + 12}`), `${tag}: cancelling Back keeps the exact draft`);
      if (w < 1000) await p.eval('history.back()'); else await p.key('Escape');
      await p.waitFor(el(discard));
      await p.clickText(`${discard} button`, 'Discard edits');
      await p.waitFor(`!${el(text)}`);
      check((await rpc('get_memory')).personal === 'Takes piano lessons.\n§\nVisits family on Sundays.', `${tag}: discarding doesn't touch saved Personal`);
      await p.clickText(`${personal} button`, 'Edit as text');
      await p.waitFor(el(text));
      await rpc('set_memory', { target: 'personal', content: 'Takes piano lessons.\n§\nVisits family on Sundays.\n§\nHas a new bicycle.' });
      await input(p, text, 'Takes piano lessons.\n---\nVisits family on Mondays.');
      await p.clickText('.ux-know-editor button', 'Save');
      await p.waitFor(`!${el(text)}`);
      check((await rpc('get_memory')).personal === 'Takes piano lessons.\n§\nVisits family on Mondays.\n§\nHas a new bicycle.', `${tag}: what an assistant adds while the text is open stays when it is saved`);
      // Test the actual move rejection, not a made-up client limit.
      await rpc('set_memory', { target: 'user', content: 'x'.repeat(mem.user_limit) });
      await p.click(`${personal} button[aria-label="Edit: Takes piano lessons."]`);
      await p.clickText(`${personal} .kept-form button`, 'Move to shared');
      await p.clickText('.dialog-actions button', 'Move to shared profile');
      await p.waitFor(el(`${personal} [role="alert"]`));
      check(await p.eval(`${el(`${personal} [role="alert"]`)}.textContent === 'The other shelf is full. Merge related entries there first.'`), `${tag}: full destination preserves the server's recovery advice`);
      await p.click('#set-skills');
      await p.waitFor(el('.skill-list'));
      await shot('skills', '#set-skills');
      check(await p.eval(`!${el('.skill-steps')} && !${el('.skill-body')} && !${el('.skill-where')} && !${el('.skill button:is(.danger-text, .btn-danger)')}`), `${tag}: skill steps, paths and removal stay off the first view`);
      await p.click('.skill[data-skill="rust-release"] .setting-disclose');
      await p.waitFor(el('.skill-steps'));
      await shot('skill-details', '.skill[data-skill="rust-release"]');
      await call(p, 'lib/ui.ts', 'm.setSettingsTab(null)');
      // Its chat first, which stays beside it. (A new chat nobody has used gives its place to the note.)
      await call(p, 'lib/workspace.ts', `m.openSession(${q(sid)})`);
      await call(p, 'lib/notes.ts', `m.openNote(${q(n.id)})`);
      await p.waitFor(`${el('.pane.focused .note-title')}?.value === 'Field notes'`, 20000);
      await still(p, noteMenu);
      await p.click(noteMenu);
      await p.waitFor(el(menu));
      await menuShot('note-menu', noteMenu);
      if (w === 750) {
        await call(p, 'lib/workspace.ts', 'm.setDualRatio(0.68)');
        await menuShot('note-menu-resized', noteMenu);
        await call(p, 'lib/workspace.ts', 'm.setDualRatio(0.5)');
      }
      await p.clickText(menu, 'Who can read this note?');
      await p.waitFor(el(toggle));
      check(await p.eval(`${el(toggle)}.getAttribute('aria-checked') === 'true' && ${el(access)}.textContent.includes('bots given the note as knowledge can still read it')`), `${tag}: hidden state plus both exceptions are visible before the switch`);
      await p.click(`${access} .setting-disclose`);
      await shot('note-access');
      check(await p.eval(`${el(`${access} dd li`)}?.textContent === ${q(bot.name)} && ${el(access)}.textContent.includes('archiving the chat doesn’t take it away') && ${el(access)}.textContent.includes('doesn’t list those chats')`), `${tag}: explains chat grants are not reported, names the known bot`);
      await p.click('.pane.focused .np-bar button');
      await p.waitFor(`document.activeElement === ${el(noteMenu)}`);
      // The remote change overlaps with the title draft. Compare, then replace it.
      const title = '.pane.focused .note-title';
      await input(p, title, 'Field notes (mine)');
      await rpc('save_note', { id:n.id, title:'Field notes (peer)', content:n.content, base_version:n.version });
      const warning = '.pane.focused .note-bar.warn';
      await p.waitFor(el(warning));
      const conflict = await p.eval(`(() => {
        const bar = ${el(warning)}, r = bar.getBoundingClientRect();
        const hits = [...bar.querySelectorAll('button')].map(b => b.getBoundingClientRect());
        return { height:r.height, rows:new Set(hits.map(hit => hit.top)).size, actions:hits.length,
          fit:hits.every(hit => hit.left >= r.left && hit.right <= r.right && hit.width >= 44 && hit.height >= ${w < 1000 ? 44 : 30}) };
      })()`);
      check(conflict.actions === 4 && conflict.fit && conflict.rows === 1 && conflict.height <= 80, `${tag}: ${conflict.height}px warning with one row of full-size conflict actions`, conflict);
      await shot('note-conflict');
      await p.clickText(`${warning} button`, 'Compare');
      await p.waitFor(el('.pane.focused .note-diff'));
      await p.clickText(`${warning} button`, 'Keep mine');
      await p.waitFor(`!${el(warning)}`);
      await p.waitFor(`${el(title)}.value === 'Field notes (mine)'`);
      await p.click(noteMenu);
      await p.clickText(menu, 'Version history');
      await p.waitFor(el('.pane.focused .nh-row:not(.now)'));
      check((await rpc('get_note',{id:n.id})).title === 'Field notes (mine)', `${tag}: conflict resolution saves the chosen draft and leaves a history`);
      await p.click('.pane.focused .np-bar button');
      const image = await p.eval(`(() => { const c = document.createElement('canvas'); c.width = 260; c.height = 100; const g = c.getContext('2d'); g.fillStyle = '#396e7a'; g.fillRect(0,0,260,100); return c.toDataURL().split(',')[1]; })()`);
      const pic = await rpc('put_note_asset', {mime:'image/png',data:image});
      const latest = await rpc('get_note',{id:n.id});
      await rpc('save_note', {id:n.id,title:latest.title,content:`${latest.content}\n![A river crossing](assets/${pic.name})`,base_version:latest.version});
      const picture = '.pane.focused .cm-pic img';
      await p.waitFor(`${el(picture)}?.naturalWidth === 260`);
      await p.click(picture);
      await p.waitFor(el(menu));
      await menuShot('picture-menu', picture);
      check(await p.eval(`${el('.ux-know-menu .menu-item.danger .menu-desc')}.textContent === 'Keeps the image file.'`), `${tag}: picture menu distinguishes removal from deletion`);
      await p.clickText(menu, 'Remove from note');
      await p.waitFor(`!${el(picture)} && ${el('.pane.focused .note-status')}?.textContent === 'Saved'`);
      check(!(await rpc('get_note',{id:n.id})).content.includes(pic.name) && (await rpc('read_note_asset',{name:pic.name})).size > 0, `${tag}: removing the picture saves the note and leaves the image file`);
      await call(p, 'components/Sidebar.tsx', "m.revealSidebarTab('notes')");
      const row = `.nrow[data-note="${n.id}"]`;
      await p.waitFor(el(`${row} .srow-more`));
      // Tap once the opening drawer has stopped moving under the pointer.
      await p.waitFor(`(${el(row)}.closest('.drawer-panel')?.getBoundingClientRect().left ?? 0) === 0`);
      await p.click(`${row} .srow-more`);
      await p.waitFor(el('.menu .menu-item'));
      await menuShot('note-library-menu', row);
      check(await p.eval(`${el('.ux-know-menu')}.querySelectorAll('.menu-item').length >= 4 && !${el('.ux-know-menu')}.querySelector('.menu-desc')`), `${tag}: a note's menu says what can be done, without a sentence`);
      await p.clickText(menu, 'Archive note');
      await p.waitFor(`!${el(row)}`);
      const archived = await rpc('get_note',{id:n.id});
      check(archived.archived && archived.keep_from_agents && archived.session_id === sid, `${tag}: archive changes list placement, not note sharing`);
      const archiveChat = await rpc('update_session', { session_id:sid, archived:true });
      check(archiveChat.archived && (await rpc('get_note',{id:n.id})).id === n.id, `${tag}: archiving its chat does not remove the note`);
      await rpc('update_session', { session_id:sid, archived:false });
      await call(p, 'lib/ui.ts', 'm.setDrawerOpen(false)');
      await call(p, 'lib/workspace.ts', `m.openSession(${q(sid)})`);
      const more = `.shared-file[data-file="${f.id}"] .shared-file-more`;
      await p.waitFor(el(more), 15000);
      await still(p, more);
      await p.click(more);
      await p.waitFor(el('.menu .menu-item'));
      await menuShot('file-card-menu', more);
      await p.key('Escape', 'Escape', 0, 27);
      await p.click(`.shared-file[data-file="${f.id}"] .shared-file-main`);
      await p.waitFor(el('.pane.focused .file-md'));
      await still(p, '.pane.focused [aria-label="File options"]');
      await p.click('.pane.focused [aria-label="File options"]');
      await p.waitFor(el('.menu .menu-item'));
      await menuShot('file-tile-menu', '.pane.focused [aria-label="File options"]');
      check(await p.eval(`${el('.ux-know-menu')}.textContent.includes('Assistants and bots can read the copy. Your file won’t change.')`), `${tag}: copying announces the audience and keeps the original`);
      await p.clickText(menu, 'Copy into shared notes');
      await p.waitFor(`${el('.pane.focused .note-title')}?.value === 'Field guide'`);
      const copies = (await rpc('list_notes')).filter(note => note.title === 'Field guide');
      const copy = copies.length === 1 && await rpc('get_note',{id:copies[0].id});
      check(copy?.content === markdown && copy.keep_from_agents === false, `${tag}: one shared copy preserves the original Markdown`);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
    } finally { peer.close(); await p.close(); }
  }
  finish();
});
