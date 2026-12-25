// Launch setup regressions. All requests go to the mock, never a model service.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const sizes = [["desktop", 1440, 900, false], ["phone", 390, 844, true], ["cover", 344, 882, true], ["fold", 884, 1104, true]];
const click = async (p, selector, text) => {
  const target = `(() => [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => (e.textContent || '').includes(${JSON.stringify(text)})))()`;
  // Into the middle of the screen: at an edge, a toast from an earlier step can cover it.
  await p.eval(`${target}?.scrollIntoView({block:'center',inline:'nearest'})`);
  await sleep(100);
  const point = await p.eval(`(() => { const r = ${target}?.getBoundingClientRect(); return r ? {x:r.x+r.width/2,y:r.y+r.height/2} : null; })()`);
  if (!point) throw new Error(`No ${selector} with ${text}`);
  await p.mouse(point.x, point.y);
  await sleep(100);
};
const fits = (p, card) => p.eval(`(() => { const c = document.querySelector(${JSON.stringify(card)}); const r = c?.getBoundingClientRect(); return !!r && r.left >= -1 && r.right <= innerWidth + 1 && c.scrollWidth <= c.clientWidth + 1; })()`);

run(async () => {
  for (const [tag, w, h, mobile] of sizes) {
    for (const theme of ["dark", "light"]) {
      // An AI that can't be saved as the one that answers: the screen stays, says why, and a second press does it.
      await mock("/__mock/reset?fresh=1&unconfigured=1&found=1");
      const p = await device();
      await p.viewport(w, h, mobile, 1);
      await signIn(p, `Launch ${tag} ${theme}`);
      await p.theme(theme);
      await p.waitFor(`document.querySelectorAll('.setup-wizard .ai-found li').length >= 2`, 12000);
      check(await fits(p, ".setup-wizard .onb-card"), `${tag} ${theme}: setup fits the screen`);
      await p.eval(`__mod('lib/store.ts').then(m => {
        window.__setDefault = m.api.setDefaultModel;
        m.api.setDefaultModel = async () => { throw new Error('Please try saving again'); };
      })`);
      await click(p, ".ai-found li button", "Use");
      await p.waitFor(`[...document.querySelectorAll('.toast')].some(t => /Could not use this AI/.test(t.textContent))`, 6000).catch(() => {});
      check(await p.eval(`!!document.querySelector('.setup-wizard') && !document.querySelector('.ai-found li button').disabled`), `${tag} ${theme}: a failed save keeps setup open with a retry`);
      check(await p.eval(`[...document.querySelectorAll('.toast')].some(t => /Could not use this AI/.test(t.textContent))`), `${tag} ${theme}: failed save explains what happened`);
      await p.shot(`${SHOTS}/launch-save-retry-${tag}-${theme}.png`);
      await p.eval(`__mod('lib/store.ts').then(m => m.api.setDefaultModel = window.__setDefault)`);
      await click(p, ".ai-found li button", "Use");
      await p.waitFor(`!document.querySelector('.setup-wizard')`, 6000);
      check(true, `${tag} ${theme}: retry saves and closes setup`);
      await p.eval(`__mod('components/Tour.tsx').then(t => t.startTour())`);
      await p.waitFor(`document.querySelector('.tour-card')`, 6000);
      await p.eval(`__mod('lib/ui.ts').then(u => u.openSetup())`);
      await p.waitFor(`document.querySelector('.setup-wizard')`, 6000);
      await sleep(400);
      check(!await p.eval(`!!document.querySelector('.tour')`), `${tag} ${theme}: reopening setup hides the tour`);
      await click(p, ".setup-later", "Not now");
      await p.waitFor(`!document.querySelector('.setup-wizard')`, 4000);
      // The form for any other service (Settings → Models → Connect).
      await p.eval(`__mod('lib/ui.ts').then(u => u.openSettings('providers'))`);
      await p.waitFor(`document.querySelector('.settings-body .models-connected .setting-head button')`, 8000);
      await click(p, ".settings-body .models-connected .setting-head button", "Connect");
      await p.waitFor(`document.querySelector('.settings-body .connect-card-btn')`, 6000);
      await click(p, ".connect-card-btn", "Another API service");
      await p.waitFor(`document.querySelector('.form-card .preset-row .chip')`, 4000);
      // (Each form opens its own.)
      const details = () => click(p, '.form-card .advanced-block .disclosure[aria-expanded="false"]', 'Connection details');
      await details();
      const format = () => p.eval(`document.querySelector('.advanced [role="radio"][aria-checked="true"]')?.textContent.trim()`);
      await click(p, '.preset-row .chip', 'OpenAI');
      check(await format() === 'Responses', `${tag} ${theme}: OpenAI preset chooses its Responses API`);
      await click(p, '.connect-card-btn', 'Local model server');
      await details();
      await click(p, '.preset-row .chip', 'llama.cpp');
      check(await format() === 'Chat Completions', `${tag} ${theme}: local preset resets API format after OpenAI`);
      await click(p, '.advanced [role="radio"]', 'Responses');
      await click(p, '.preset-row .chip', 'Ollama');
      check(await format() === 'Chat Completions', `${tag} ${theme}: Ollama resets a manually changed API format`);
      await click(p, '.connect-card-btn', 'Another API service');
      await details();
      await click(p, '.preset-row .chip', 'OpenRouter');
      check(await format() === 'Chat Completions', `${tag} ${theme}: OpenRouter uses Chat Completions`);
      check(await p.eval(`document.querySelector('.form-card').textContent.includes("Localhost (127.0.0.1) means your Tessera server, not this device.")`), `${tag} ${theme}: address hint explains which computer it means`);
      check(await fits(p, '.settings-body'), `${tag} ${theme}: presets fit without horizontal clipping`);
      await p.shot(`${SHOTS}/launch-provider-presets-${tag}-${theme}.png`);
      check(p.errors.length === 0, `${tag} ${theme}: no page errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
