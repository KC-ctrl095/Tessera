import { SHOTS, check, choose, chosen, device, finish, formFields, mock, openMore, run, signIn, wsClient } from './cdp.mjs';

run(async () => {
  for (const [label, w, h, mobile] of [['desktop', 1440, 900, false], ['phone-344', 344, 780, true], ['phone-412', 412, 892, true]]) {
    await mock('/__mock/reset');
    const c = await wsClient(`checks ${label}`);
    const actual = (await c.rpc('set_model_role', { role: 'utility', model: label === 'phone-344' ? null : 'anthropic/claude-haiku-5' })).result;
    check(actual.roles.find(r => r.name === 'utility').resolved?.model === (label === 'phone-344' ? undefined : 'claude-haiku-5'), `${label}: utility role fixture`);
    const expected = label === 'phone-344' ? 'Claude Sonnet 5.5 · Thinking: High' : 'Claude Haiku 5 · Thinking: Low';
    const legacy = (await c.rpc('save_job', { job: {
      id: '', name: 'Inbox alert', schedule: '*/5 * * * *', prompt: 'Run `./check-inbox` and notify if it prints something.', cwd: '/home/demo/projects', enabled: true, permission: 'default',
    } })).result;
    check(!legacy.model, `${label}: an old app's server default stays unset`);
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2 : 1);
    await signIn(p, `Checks ${label}`);
    await p.theme(label === 'phone-412' ? 'light' : 'dark');
    const modelLine = `document.querySelector('.job-model-line')?.textContent`;
    const expectModel = async (text) => p.waitFor(`${modelLine} === ${JSON.stringify(text)}`);
    const editor = async (job) => p.eval(`__mod('lib/ui.ts').then(m => { m.setJobEditor(null); setTimeout(() => m.openJobEditor(${JSON.stringify(job)}), 100); })`);
    await p.eval(`__mod('lib/ui.ts').then(m => m.openJobEditor(${JSON.stringify({ ...legacy, model: undefined })}))`);
    await p.waitFor(`document.querySelector('.job-editor-view')?.textContent.includes('288 runs a day')`);
    check(true, `${label}: shows nominal cost`);
    await openMore(p);
    await p.waitFor(`document.querySelector('.job-editor-view')?.textContent.includes('Review command')`);
    await p.shot(`${SHOTS}/job-migration-${label}.png`);
    await p.clickText('.job-editor-view button', 'Review command');
    await p.waitFor(`document.querySelector('.job-editor-view textarea[aria-label="Command on this server"]')?.value === './check-inbox'`);
    check(await p.eval(`document.querySelector('.job-editor-view').textContent.includes('288 runs a day, no model')`), `${label}: cost updates without saving`);
    check(await chosen(p,'Model') === null && !(await formFields(p)).includes('What should it do?'), `${label}: a check that only notifies has no model and no prompt to fill in`, await formFields(p));
    check(!(await c.rpc('list_jobs')).result.find(j => j.id === legacy.id).check, `${label}: suggestion did not change the active task`);
    await p.shot(`${SHOTS}/job-command-${label}.png`);
    check(await chosen(p,'When it prints something') === 'Send me a notification', `${label}: what the prompt asked for is what is chosen`);
    await choose(p,'When it prints something','Start a chat with it');
    await p.waitFor(`document.querySelector('.job-editor-view').textContent.includes('Thinking')`);
    check(await p.eval(`(() => {
      const editor = document.querySelector('.job-editor-view');
      return editor.textContent.includes('288 runs a day, uses a model only with output')
        && !editor.textContent.includes('small model or the server default');
    })()`), `${label}: the cost line does not predict the model`);
    await expectModel(expected);
    check(true, `${label}: existing converted task previews ${expected}`);
    await p.eval(`document.querySelector('.job-model-line').scrollIntoView({block:'center'})`);
    await p.shot(`${SHOTS}/job-model-${label}.png`);
    await editor(null);
    // (A new one is a reminder first.)
    await p.waitFor(`document.querySelector('.job-editor-view textarea[aria-label="Remind me to"]')?.value === ''`);
    await p.clickText('.job-editor-view .form-kind button', 'AI task');
    await p.waitFor(`document.querySelector('.job-editor-view input')?.value === ''`);
    await openMore(p);
    await expectModel(expected);
    check(true, `${label}: new standalone task previews ${expected}`);
    const costs = await p.eval(`__mod('lib/store.ts').then(m => {
      const original = JSON.stringify, providers = m.state.providers;
      let lists = 0, previews = 0;
      JSON.stringify = (v, ...rest) => {
        if (v === providers || (Array.isArray(v) && v.includes(providers))) lists++;
        if (v?.method === 'preview_job') previews++;
        return original(v, ...rest);
      };
      try {
        for (const [selector, text] of [['input', 'Morning task'], ['textarea', 'Check the weather.']]) {
          const field = document.querySelector('.job-editor-view ' + selector);
          for (const char of text) { field.value += char; field.dispatchEvent(new Event('input', { bubbles: true })); }
        }
      } finally { JSON.stringify = original; }
      return { lists, previews };
    })`);
    check(!costs.lists && !costs.previews, `${label}: typing does not serialize the providers or request another model`, costs);
    await p.click('.job-editor-view button[type=submit]');
    await p.waitFor(`!document.querySelector('.job-editor-view')`);
    const saved = (await c.rpc('list_jobs')).result.find(j => j.name === 'Morning task');
    check(saved?.model?.provider === '@' && saved.model.model === 'utility', `${label}: new task saves the previewed small choice`);
    const forge = (await c.rpc('list_bots')).result.find(b => b.name === 'Forge');
    await editor({ ...legacy, id: '', bot_id: forge.id, model: undefined, thinking: undefined });
    await openMore(p);
    await expectModel('Claude Sonnet 5.5 · Thinking: High');
    check(true, `${label}: new duty previews the bot's model and thinking`);
    const job = (await c.rpc('save_job', { job: { ...legacy, model: undefined, prompt: '', check: { command: 'cat "$file"', notify: true } } })).result;
    const refused = await c.rpc('run_job', { id: job.id });
    check(refused.error?.message === 'Update the app to run this check from here.', `${label}: old request refused plainly`);
    check((await c.rpc('list_job_runs', { id: job.id })).result.length === 0, `${label}: old request started nothing`);
    check(await p.eval(`__mod('lib/jobActions.ts').then(m => m.runJobNow(${JSON.stringify(job)}))`), `${label}: new app starts the check`);
    await editor(job);
    const reason = "Needs approval: Reads files that couldn't be checked first.";
    await p.waitFor(`document.querySelector('.job-editor-view .form-run')?.textContent.includes(${JSON.stringify(reason)})`);
    check(/^Wasn’t allowed to run .*: Needs approval/.test(await p.eval(`document.querySelector('.job-editor-view .form-run').innerText.trim()`)), `${label}: how the last run went stands on top with its reason, without opening a chat`);
    await openMore(p);
    check(await chosen(p,'Model') === null, `${label}: and still no model for a check`);
    await p.waitFor(`document.querySelector('.job-editor-view .form-run-row')?.textContent.includes(${JSON.stringify(reason)})`);
    check(true, `${label}: the runs before give their reason too`);
  }
  await mock('/__mock/reset?legacy_jobs=1');
  const c = await wsClient('old task server');
  const job = (await c.rpc('save_job', { job: {
    id: '', name: 'Read the weather', schedule: '@daily', prompt: 'Summarize the weather.', cwd: '/home/demo/projects', enabled: true, permission: 'default',
  } })).result;
  const p = await device();
  await signIn(p, 'New app on old server');
  await p.eval(`__mod('lib/ui.ts').then(m => m.openJobEditor(${JSON.stringify(job)}))`);
  await openMore(p);
  check(await chosen(p,'Model') === 'Server default' && !await p.eval(`!!document.querySelector('.job-model-line')`), 'old server: editor uses production wording, without a model prediction', await chosen(p,'Model'));
  check(await p.eval(`__mod('lib/jobActions.ts').then(m => m.runJobNow(${JSON.stringify(job)}))`), 'old server: new app runs a prompt through the old request');
  const [run] = (await c.rpc('list_job_runs', { id: job.id })).result;
  check(!!run?.session_id, 'old server: prompt run still has a chat to open');
  finish();
});
