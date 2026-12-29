// The user's own Claude Code shows up as "Claude (your subscription)" in the model menu and Settings.
import { SHOTS, check, device, finish, mock, optionsPage, run, signIn, sleep } from "./cdp.mjs";

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/claude-code?state=ready");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Claude check");
  await sleep(1200);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_2b7e91c04d5a', { pane: m.workspace.focused() }))`);
  await sleep(800);
  const prov = await p.eval(`__mod('lib/store.ts').then(m => JSON.stringify(m.state.providers.find(x => x.id === 'claude-code') ?? null))`);
  const pv = JSON.parse(prov);
  check(pv && pv.kind === "claude_code" && pv.authenticated, "the claude-code provider is listed", pv);
  // The model menu groups it under its own name.
  await p.eval(`[...document.querySelectorAll('.pane.focused .model-chip, .pane.focused .model-sub')].find((e) => e.offsetParent)?.click()`);
  await p.waitFor(`document.querySelector('.pop-model .model-group')`, 3000);
  const heads = await p.eval(`[...document.querySelectorAll('.model-group-head')].map(e => e.textContent)`);
  check(heads.some((h) => h.includes("Claude (your subscription)")), "the model menu lists Claude (your subscription)", heads);
  await p.shot(`${SHOTS}/claude-model-menu.png`);
  const status = await p.eval(`__mod('lib/store.ts').then(m => m.api.claudeCodeStatus(true))`);
  check(status?.signed_in && status?.plan === "max", "claude_code_status answers through the api helper", status);
  await p.eval(`__mod('components/Settings.tsx').catch(() => null)`);
  // The same compacting status/card and truthful opaque summary,
  // plus counted and estimated context at all device widths.
  await p.eval(`document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); document.body.click()`);
  const chat = await p.eval(`__mod('lib/store.ts').then(m => m.api.createSession({ model:{provider:'claude-code',model:'opus'}, title:'Claude work state' }))`);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${chat.id}', { pane:m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('.pane.focused .composer textarea')`, 6000);
  await p.eval(`__mod('lib/store.ts').then(async m => { await m.api.setGoal('${chat.id}', 'Keep work state through compaction'); await m.api.send('${chat.id}', [{type:'text',text:'Hello'}], 'auto'); })`);
  // The goal is drawn in the conversation, as its turn's first line (the strip above the composer is gone).
  await p.waitFor(`[...document.querySelectorAll('.pane.focused :is(.plan-goal, .turn-fold-head:has(> .work-mark > .plan-mark))')].some(e => e.textContent.includes('Keep work state'))`, 6000);
  await p.eval(`__mod('lib/store.ts').then(m => { window.__compactStore = m; })`);
  await p.waitFor(`window.__compactStore.state.sessions['${chat.id}']?.info.status === 'idle' && window.__compactStore.state.sessions['${chat.id}']?.entries.some(e => e.kind === 'assistant')`, 12000);
  await p.eval(`__mod('lib/store.ts').then(m => m.api.compact('${chat.id}'))`);
  // The status shows inline as the action, and in the header or the line above the composer.
  await p.waitFor(`[...document.querySelectorAll('.pane.focused :is(.state-words, .turn-fold-now)')].some(e => e.textContent.startsWith('Shortening the chat history'))`, 4000);
  check(true, 'Claude compaction uses native in-progress status');
  await p.waitFor(`document.querySelector('.pane.focused .compaction')`, 6000);
  for (const [name,w,h] of [['desktop',1440,900],['folded',344,740],['fold',690,829]]) {
    await p.viewport(w,h,name !== 'desktop', name === 'desktop' ? 1 : 2);
    for (const theme of ['dark','light']) {
      await p.theme(theme);
      await p.eval(`document.querySelector('.pane.focused .compaction-head')?.click()`);
      await p.waitFor(`document.querySelector('.pane.focused .compaction-body')`, 2000).catch(async () => { await p.eval(`document.querySelector('.pane.focused .compaction-head')?.click()`); });
      await p.eval(`document.querySelector('.pane.focused .compaction')?.scrollIntoView({block:'center'})`);
      await p.wait(120);
      check(await p.eval(`document.documentElement.scrollWidth <= innerWidth + 1`), `${name}-${theme}: work state fits viewport`);
      const text = await p.eval(`document.querySelector('.pane.focused .compaction')?.textContent`);
      check(text?.startsWith('Older part shortened, nothing deleted') && text.includes('keeps its summary to itself') && !/\b0 (after|tokens)/.test(text), `${name}-${theme}: opaque Claude checkpoint is honest`, text);
      check(await p.eval(`[...document.querySelectorAll('.pane.focused :is(.plan-goal, .turn-fold-head:has(> .work-mark > .plan-mark))')].some(e => e.textContent.includes('Keep work state'))`), `${name}-${theme}: goal survives compaction`);
      await p.shot(`${SHOTS}/claude-work-state-${name}-${theme}.png`);
    }
  }
  await p.viewport(1440,900);
  await p.waitFor(`document.querySelector('.pane.focused .opts-btn')`, 5000); // (a narrow tile has none)
  await p.eval(`document.querySelector('.pane.focused .opts-btn').click()`);
  await p.waitFor(`document.querySelector('.pop-options')`, 3000);

  await optionsPage(p, 'room');
  check((await p.eval(`document.querySelector('.pop-options')?.textContent`))?.match(/\d+% of/) && !(await p.eval(`document.querySelector('.pop-options')?.textContent`)).includes('About'), 'a counted context says its number plainly');
  await p.shot(`${SHOTS}/claude-context-reported.png`);
  await p.eval(`__mod('lib/store.ts').then(m => m.setState('sessions','${chat.id}','info','context','source','estimated'))`);
  check((await p.eval(`document.querySelector('.pop-options')?.textContent`))?.includes('About '), 'an estimated context says about');
  await p.shot(`${SHOTS}/claude-context-estimated.png`);
  await p.eval(`document.body.click()`);
  console.log("errors", p.errors);
  check(p.errors.length === 0, "no page errors", p.errors);
  await p.close();
  finish();
});
