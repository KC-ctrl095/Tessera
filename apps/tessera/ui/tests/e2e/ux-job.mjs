import { SHOTS, check, choose, chosen, device, fillForm, finish, mock, openMore, run, signIn, sleep, written, wsClient } from './cdp.mjs';

const q = JSON.stringify;
const el = selector => `document.querySelector(${q(selector)})`;
const editor = '.job-editor-view';
const ui = (p, code) => p.eval(`__mod('lib/ui.ts').then(m => m.${code})`);
const scroll = (p, selector) => p.eval(`${el(selector)}.scrollIntoView({block:'center',behavior:'instant'})`);
const row = (name) => `[...document.querySelectorAll('.sidebar .srow')].find(r => r.querySelector('.srow-title')?.textContent === ${q(name)} && r.getBoundingClientRect().width > 0)`;
const shot = async (p, name, tag) => {
  await p.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:1, y:1 });
  await p.eval('document.fonts.ready.then(() => true)');
  await sleep(280);
  await p.shot(`${SHOTS}/${name}-${tag}.png`);
};

async function scenario(w, h, touch, theme) {
  const tag = `${w}-${theme}`;
  await mock('/__mock/reset');
  const p = await device(), c = await wsClient(`Jobs ${tag}`);
  const rpc = async (method, params) => {
    const r = await c.rpc(method, params);
    if (r.error) throw Error(`${method}: ${q(r.error)}`);
    return r.result;
  };
  const save = (job) => rpc('save_job', {job});
  const draft = {id:'', name:'Morning reading', schedule:'30 8 * * 1-5', prompt:'Summarize the reading list.', cwd:'/home/user/projects', enabled:true, permission:'ask'};
  const sidebar = () => p.eval(`__mod('components/Sidebar.tsx').then(m => m.revealSidebarTab('jobs'))`);
  try {
    await p.viewport(w,h,touch,touch ? 2 : 1);
    await p.send('Emulation.setTimezoneOverride', {timezoneId:'America/Los_Angeles'});
    const forge = (await rpc('list_bots')).find(b => b.name === 'Forge');
    const task = await save({...draft, until:Date.now()+10*86400000, max_runs:2});
    const paused = await save({...draft, name:'Label proof', enabled:false, max_runs:1, schedule:'@every 1h'});
    const command = await save({...draft, name:'Shelf check', prompt:'', check:{command:'printf "Shelf clear\\n"', notify:true}});
    const duty = await save({...draft, name:'Desk briefing', bot_id:forge.id});
    await signIn(p, `Jobs ${tag}`);
    await p.theme(theme);
    await sidebar();
    await p.waitFor(`${row(command.name)} && ${row(task.name)}`);
    await shot(p,'sidebar',tag);
    await ui(p, 'setDrawerOpen(false)');
    await ui(p, `openBotEditor(${q(forge.id)})`);
    await p.waitFor(el('#bot-tasks'));
    await p.eval(`${el('#bot-tasks')}.click()`);
    const dutyRow = `document.querySelector('.bot-tasks [data-job="${duty.id}"]')`;
    await p.waitFor(dutyRow);
    await p.eval(`${dutyRow}.scrollIntoView({block:'center',behavior:'instant'})`);
    await shot(p,'duties',tag);
    const said1 = await p.eval(`(r => ({ words: r.innerText.replace(/\\s+/g,' ').trim(), over: (b => b.scrollWidth - b.clientWidth)(r.closest('.form-body')), right: Math.round(r.getBoundingClientRect().right - r.closest('.form-body').getBoundingClientRect().right) }))(${dutyRow})`);
    check(said1.words === `${duty.name} Weekdays at 8:30 AM` && said1.over <= 1 && said1.right <= 0, `${tag}: a bot's task says its name and when in one row, without sideways scroll`, said1);
    await ui(p, 'setBotEditor(null)');
    await sidebar();
    await p.waitFor(row(command.name));
    check(await p.eval(`(() => { const r = ${row(command.name)}; return !r.textContent.includes('printf') && !r.textContent.includes('runs a day') && !r.querySelector('.srow-main').hasAttribute('title') && r.textContent.includes('Next run'); })()`), `${tag}: command row shows timing without command, raw schedule or predictions`);
    const openMenu = async (name) => {
      await p.eval(`(${row(name)}).querySelector('.srow-more').click()`);
      await p.waitFor(`${el('.menu-pop .menu-item')} && ${el('.menu-pop')}.getAnimations({subtree:true}).every(a => a.playState !== 'running')`);
    };
    const confirm = '.modal[role="dialog"]';
    await openMenu(paused.name);
    await p.clickText('.menu-pop .menu-item', 'Run now');
    await p.waitFor(`${el('.dialog-text')}?.textContent.includes('last run allowed')`);
    check(await p.eval(`${el('.dialog-text')}.textContent === 'This uses the last run allowed. The schedule stays paused.'`), `${tag}: confirmation describes the last allowed run and paused schedule`);
    await p.clickText(`${confirm} button`, 'Run now');
    // While it runs its row has the words of the run's own chat, nothing of its times.
    const works = `${row(paused.name)}?.querySelector('.state-line[data-state="working"]')`;
    await p.waitFor(works);
    const says = await p.eval(`__mod('lib/store.ts').then(s => __mod('lib/chatState.ts').then(m => [${row(paused.name)}.querySelector('.state-line .state-words').textContent, m.chatState(s.state.jobs.find(j => j.id === ${q(paused.id)}).last_session)?.words]))`);
    check(says[0] === says[1] && !/every|hour/i.test(says[0]), `${tag}: while it runs its row says what the run's chat says`, says);
    const latest = (await rpc('list_jobs')).find(j => j.id === paused.id);
    check(latest.runs === 1 && !latest.enabled && !latest.next_run, `${tag}: run while paused uses exactly one slot without resuming`);
    await p.waitFor(`${row(paused.name)} && !${works}`);
    await rpc('send', {session_id:latest.last_session, content:[{type:'text',text:'Ask me to approve deleting a demo note.'}]});
    // What it waits for stands under its name, in the words and with the sign its chat has everywhere.
    const asks = `(${row(paused.name)})?.querySelector('.state-line[data-state="needs"]:has(.sq-approval) .state-words')?.textContent`;
    await p.waitFor(`(${asks})?.length > 3`);
    check(await p.eval(`${row(paused.name)}.textContent.includes('Paused') && ${row(paused.name)}.classList.contains('paused')`), `${tag}: a paused schedule and approval waiting are separate`);
    await openMenu(paused.name);
    await p.clickText('.menu-pop .menu-item', 'Stop this run');
    await p.waitFor(`${el('.dialog-text')}?.textContent.includes('The schedule stays as it is.')`);
    await p.clickText(`${confirm} button`, 'Stop this run');
    await p.waitFor(`${row(paused.name)} && !(${asks})`);
    check((await rpc('list_jobs')).find(j => j.id === paused.id).enabled === false, `${tag}: Stop doesn't resume the schedule`);
    await ui(p, 'setDrawerOpen(false)');
    await ui(p, `openJobEditor(${q(task)})`);
    await p.waitFor(el(`${editor} .when`));
    await shot(p,'editor-schedule',tag);
    const editorText = `${el(editor)}.innerText`;
    // (Some versions put a narrow space before AM and PM.)
    const said = (selector) => p.eval(`(${el(selector)}?.innerText ?? '').replace(/\\s+/g,' ')`);
    const here = await p.eval(`new Date(${task.next_run}).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'}).replace(/\\s/g,' ')`);
    const next = await said(`${editor} .job-next-runs`);
    check(next.startsWith('Next: ') && next.includes(` ${here}`) && !/\d:\d\d:\d\d/.test(next), `${tag}: the next run stands on the device's clock, second not invented`, next);
    check(here === '8:30 AM' || next.includes('8:30 AM on the server'), `${tag}: where the server's clock differs, its time is said too`, next);
    const scheduleInput = `${editor} input[aria-label="Schedule expression"]`;
    check(await chosen(p,'How often') === 'Weekdays' && await written(p,'Time') === '08:30' && !await p.eval(el(scheduleInput)) && !await p.eval(`${editorText}.includes(${q(task.schedule)})`), `${tag}: when it runs stands in words, its expression nowhere`);
    await choose(p,'How often','Custom');
    check(await p.eval(`${el(scheduleInput)}.value === ${q(task.schedule)} && ${el(scheduleInput)}.offsetHeight > 0 && document.querySelectorAll('${editor} input[aria-label="Schedule expression"]').length === 1`), `${tag}: Custom shows the exact expression to edit, once`);
    await choose(p,'How often','Weekdays');
    check(await written(p,'Time') === '08:30' && !await p.eval(el(scheduleInput)) && (await said(`${editor} .job-next-runs`)) === next, `${tag}: back at Weekdays the time is still there, and the run that is planned`);
    // What few need: folded, with what isn't as usual in its line.
    check((await said(`${editor} .form-more-sum`)).includes('2 runs at most') && !await p.eval(el('#task-limits')), `${tag}: the folded line says the limit`, await said(`${editor} .form-more-sum`));
    await openMore(p);
    await scroll(p, '#task-limits');
    await shot(p,'editor-limits',tag);
    const lastDay = await p.eval(`(d => [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-'))(new Date(${task.until - 1}))`);
    check(await written(p,'At most this many runs') === '2' && await written(p,'Last day') === lastDay && await chosen(p,'Ends') === 'On a date or after some runs', `${tag}: the editor shows the count and the last allowed day beside the limit`, [await written(p,'At most this many runs'), await written(p,'Last day'), await chosen(p,'Ends')]);
    // What it promises is always worked out for what stands in the form, not for what was saved.
    const before = await p.eval(`(d => { d.setDate(d.getDate()-1); return [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-'); })(new Date(${task.next_run}))`);
    await fillForm(p,'Last day',before);
    await p.waitFor(`${el(`${editor} .job-next-runs`)}?.innerText === 'It ends before its next run'`, 4000).catch(() => {});
    check(await said(`${editor} .job-next-runs`) === 'It ends before its next run', `${tag}: a last day before the next run no longer promises it`, await said(`${editor} .job-next-runs`));
    await fillForm(p,'Last day','2027-03-14');
    await p.waitFor(`${el(`${editor} .job-next-runs`)}?.innerText.startsWith('Next: ')`, 4000).catch(() => {});
    check(await written(p,'Last day') === '2027-03-14' && await said(`${editor} .job-next-runs`) === next, `${tag}: a changed limit across DST shows its day, and the run that comes before it`, await said(`${editor} .job-next-runs`));
    await choose(p,'Run as','Forge');
    check(/Forge$/.test(await chosen(p,'Run as')) && await written(p,'Folder') === task.cwd && await chosen(p,'When should it ask you?') === 'Ask me', `${tag}: another bot leaves the task's folder and permission as they were`, [await chosen(p,'Run as'), await written(p,'Folder'), await chosen(p,'When should it ask you?')]);
    const expression = (text) => fillForm(p,'Schedule expression',text);
    await choose(p,'How often','Custom');
    await expression('61 8 * * *');
    await p.click(`${editor} button[type=submit]`);
    await p.waitFor(`${el(`${editor} .field-wrong`)}?.textContent === 'That isn’t a time I understand'`);
    check(!await p.eval(el(`${editor} .form-error`)), `${tag}: a schedule nobody can read is said where it stands, once`);
    const refused = (await rpc('list_jobs')).find(j => j.id === task.id);
    check(refused.schedule === task.schedule && refused.until === task.until && !refused.bot_id && /Forge$/.test(await chosen(p,'Run as')) && await written(p,'Schedule expression') === '61 8 * * *', `${tag}: refused save keeps the draft visible and the saved task intact`, refused);
    await expression(task.schedule);
    await p.click(`${editor} button[type=submit]`);
    await p.waitFor(`!${el(editor)}`);
    const updated = (await rpc('list_jobs')).find(j => j.id === task.id);
    check(updated.until === Date.parse('2027-03-15T07:00:00Z') && updated.bot_id === forge.id && updated.cwd === task.cwd && updated.permission === task.permission, `${tag}: saved cutoff uses the post-DST device offset and keeps real execution settings`, updated);
    await ui(p, 'setJobEditor(null)');
    await ui(p, `openJobEditor(${q(command)})`);
    await p.waitFor(`${el(`${editor} input[aria-label="Name"]`)}?.value === ${q(command.name)}`);
    await p.waitFor(`![...document.querySelectorAll('.toast')].some(t => t.textContent.includes('Saved for'))`);
    await shot(p,'editor-command',tag);
    check(await written(p,'Command on this server') === command.check.command && await written(p,'What should it do?') === null, `${tag}: a command task shows its command, and no empty prompt beside it`);
    check(!p.errors.length, `${tag}: no browser exceptions`, p.errors);
  } finally { c.close(); await p.close(); }
}

run(async () => {
  for (const [w,h,touch] of [[344,882,true],[412,915,true],[840,900,true],[1440,900,false]]) {
    for (const theme of ['dark','light']) await scenario(w,h,touch,theme);
  }
  finish();
});
