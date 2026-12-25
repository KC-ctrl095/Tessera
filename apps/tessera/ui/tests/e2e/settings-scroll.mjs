// A slow reply must not pull a reader back to the top or take the keyboard back.
import { check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const open = (p, dest) => p.eval(`__mod('lib/ui.ts').then(u => u.openSettings(${JSON.stringify(dest)}))`);
const closeSettings = (p) => p.eval(`__mod('lib/ui.ts').then(u => u.setSettingsTab(null))`);
const top = (p) => p.eval(`document.querySelector('.settings-body').scrollTop`);
const near = (a, b) => Math.abs(a - b) <= 2;
const frames = (p) => p.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))`);
// Hold the real mock replies until we've inspected the page, even if a second poll starts.
const hold = (p, method) => p.eval(`__mod('lib/store.ts').then(({ api }) => {
  const get = api.${method};
  window.pending = false;
  const gate = new Promise(resolve => window.release = () => { api.${method} = get; resolve(); });
  api.${method} = async (...args) => {
    const result = await get(...args);
    window.pending = true;
    await gate;
    return result;
  };
})`);

async function scrollDown(p, touch) {
  const { cx: x, cy: y } = await p.box('.settings-body');
  if (touch) {
    const move = (type, dy) => p.send('Input.dispatchTouchEvent', { type, touchPoints: dy == null ? [] : [{ x, y: y + dy }] });
    await move('touchStart', 100);
    for (const dy of [50, 0, -50, -100]) await move('touchMove', dy);
    await sleep(180); // release without a fling
    await move('touchEnd');
  } else await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 200 });
  await sleep(180);
}

run(async () => {
  await mock('/__mock/reset');
  for (const [w, h, touch] of [[1280, 720, false], [344, 740, true]]) {
    const p = await device();
    await p.viewport(w, h, touch);
    await signIn(p, `Settings scroll ${w}`);
    await p.theme(touch ? 'light' : 'dark');

    await open(p, 'web');
    await p.waitFor(`document.querySelector('#voice-recognition')`);
    await p.click('#set-voice .disclosure');
    await p.eval(`(() => { const s = document.querySelector('#voice-route select'); s.value = 'service'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await p.waitFor(`document.querySelector('#voice-service input')`);
    // Going to a field (Tab does it like this) puts it above the save bar, which ends where the page does.
    const bar = await p.eval(`(() => { const end = (e) => Math.round(e.getBoundingClientRect().bottom), field = document.querySelector('#voice-service input');
      field.scrollIntoView({ block: 'nearest' }); const bar = document.querySelector('.sticky-actions');
      return { field: end(field), bar: Math.round(bar.getBoundingClientRect().top), save: end(bar.querySelector('button')), ends: end(bar), page: end(document.querySelector('.settings-body')) }; })()`);
    check(bar.field <= bar.bar && bar.save <= bar.page - 8 && near(bar.ends, bar.page), `${w} the save bar never covers the field you go to, nor touches the edge`, bar);
    await p.click('#voice-service input'); // the address of a service of one's own, half typed
    await p.waitFor(`document.activeElement.matches('#voice-service input')`, 3000);
    await p.eval(`document.activeElement.select()`);
    await p.type('fr');
    await scrollDown(p, touch);
    await hold(p, 'getVoice');
    const before = await top(p);
    await p.waitFor(`window.pending`); // Voice refreshes every 1.5 seconds
    await frames(p);
    const during = await top(p);
    const editing = () => p.eval(`document.activeElement?.matches('#voice-service input') && document.activeElement.value === 'fr'`);
    const focused = await editing();
    await p.eval('release()');
    await frames(p);
    const after = await top(p);
    console.log(w, 'voice', { before, during, after });
    check(before > 150 && near(before, during) && near(before, after), `${w} voice refresh keeps the page in place`);
    check(focused && await editing(), `${w} voice refresh keeps the draft and focus`);

    // The old Voice link follows a card while it loads. A new row link must win immediately.
    await open(p, 'voice');
    await frames(p);
    await open(p, { tab: 'web', id: 'web-search-first' });
    await p.waitFor(`document.activeElement?.id === 'web-search-first'`);
    await frames(p);
    const linked = await top(p);
    check(linked < 100, `${w} the new link wins over a still settling card`, linked);
    await closeSettings(p);

    // Don't jump to a slow target if the user has already started reading the rest of Web.
    await hold(p, 'getVoice');
    await open(p, { tab: 'web', id: 'voice-language' });
    await p.waitFor(`window.pending`);
    await p.waitFor(`document.querySelector('#web-search-first')`); // the page is there without the slow part after a second
    await frames(p);
    await scrollDown(p, touch);
    const reading = await top(p);
    await p.eval('release()');
    await p.waitFor(`document.querySelector('#voice-language')`);
    await frames(p);
    const late = await top(p);
    console.log(w, 'late voice link', { reading, late });
    check(reading > 60 && near(late, reading) && await p.eval(`document.activeElement?.id !== 'voice-language'`),
      `${w} manual scrolling beats delayed row focus`);
    await closeSettings(p);

    // Force enough profile entries for the last disclosure to require scrolling on both sizes.
    await p.eval(`__mod('lib/store.ts').then(({ api }) => {
      const get = api.getMemory;
      api.getMemory = async () => ({...await get(), user: Array.from({length: 32}, (_, i) => 'Example ' + i).join('\\n§\\n')});
    })`);
    await hold(p, 'listSkills');
    await open(p, 'memory');
    await p.waitFor(`document.querySelector('#set-skills')`);
    await p.click('.profile-shelf[data-shelf="user"] .disclosure');
    await p.box('#set-skills');
    const atSkills = await top(p);
    await p.click('#set-skills');
    await p.waitFor('window.pending');
    const loading = await top(p);
    await p.eval('release()');
    await p.waitFor(`document.querySelector('.skill-list')`);
    const loaded = await top(p);
    console.log(w, 'skills', { atSkills, loading, loaded });
    check(atSkills > 100 && near(atSkills, loading) && near(atSkills, loaded), `${w} opening slow Saved skills keeps the page in place`);

    // Restore a remembered position even if data takes longer than 30 frames.
    await p.eval(`document.querySelector('.settings-body').scrollTop = 300`);
    await frames(p);
    await open(p, 'help');
    await p.waitFor(`document.querySelector('.help-guides')`);
    await frames(p);
    await hold(p, 'getMemory');
    await open(p, 'memory');
    await p.waitFor('window.pending');
    await sleep(850);
    await p.eval('release()');
    await p.waitFor(`document.querySelector('#set-skills')`);
    // The overview is intentionally short. Simulate delayed expansion without pointer
    // input (a real tap cancels automatic restoration) to give it room to scroll.
    check(await top(p) === 0 && !await p.eval(`!!document.querySelector('.profile-shelf li')`), `${w} returning shows the overview without saved text`);
    await p.eval(`document.querySelector('.profile-shelf[data-shelf="user"] .disclosure').click()`);
    await frames(p);
    check(near(await top(p), 300), `${w} returning to a slow section restores its position`, await top(p));

    // This time leave again with its restore still pending.
    await p.eval(`document.querySelector('.settings-body').scrollTop = 320`);
    await frames(p);
    await open(p, 'help');
    await p.waitFor(`document.querySelector('.help-guides')`);
    await frames(p);
    await hold(p, 'getMemory');
    await open(p, 'memory');
    await p.waitFor('window.pending');
    await open(p, 'help');
    await p.eval('release()');
    await sleep(250);
    const help = await top(p);
    check(near(help, 0), `${w} a late scroll restore cannot move another section`, help);

    // A data-dependent row arrives after the user has already continued with Tab in the header.
    await hold(p, 'getModelRoles');
    const target = { tab: 'models', id: 'background-memory-model' };
    await open(p, target);
    await p.waitFor(`window.pending && document.querySelector('.default-model')`);
    await p.eval(`document.querySelector('.settings-head h3').focus()`);
    await p.key('Tab', 'Tab', 0, 9);
    const close = `document.activeElement?.matches('.settings-head button[aria-label="Close settings"]')`;
    check(await p.eval(close), `${w} Tab from the header reached Close`);
    await p.eval('release()');
    await p.waitFor(`document.getElementById('${target.id}')`);
    await frames(p);
    check(await p.eval(close), `${w} a late row cannot steal focus after Tab`, await top(p));
    await open(p, target);
    await p.waitFor(`document.activeElement?.id === '${target.id}'`);
    check(await top(p) > 100, `${w} an intentional row link still scrolls and focuses`);
    check(!p.errors.length, `${w} no browser errors`, p.errors);
    await p.close();
  }
  finish();
});
