// Turning YOLO on: the question before it (two sentences anyone understands, the first time in each chat),
// where "Cancel" leads, and what is said when it goes on without a question. On a computer and a folded phone.
import { SHOTS, check, device, finish, mock, optionsPage, run, signIn, sleep, wsClient } from './cdp.mjs';

const OPTS = '.tile-opts:not(.tile-opts-loading)';
const INPUT = '.pane.focused .composer textarea';
const one = (s) => `document.querySelector(${JSON.stringify(s)})`;

run(async () => {
  for (const [w, h, touch] of [[1440, 900, false], [344, 882, true]]) {
    for (const theme of ['dark', 'light']) {
      const at = `${w}/${theme}`;
      await mock('/__mock/reset');
      const ws = await wsClient(`YOLO ${at}`), p = await device();
      await p.viewport(w, h, touch, touch ? 2.6 : 1);
      await signIn(p, `YOLO ${at}`);
      await p.theme(theme);
      const chat = async (title) => {
        const id = (await ws.rpc('create_session', { title })).result.id;
        await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(id)}, { pane: m.workspace.focused() }))`);
        await sleep(400);
        return id;
      };
      const mode = async (id) => (await ws.rpc('get_session', { session_id: id })).result.info.permission;
      const options = async () => {
        if (await p.eval(`!!${one(OPTS)}`)) return;
        await p.eval(`[...document.querySelectorAll('.pane.focused .opts-btn, .pane.focused .title-menu')].find((b) => b.offsetParent)?.click()`);
        await optionsPage(p, 'permission');
        await sleep(350);
      };
      const pick = async (name) => { await options(); await p.clickText(`${OPTS} .perm-seg button`, name); await sleep(500); };
      const command = async (words) => {
        await p.eval(`${one(INPUT)}.focus()`);
        await p.type(words);
        await p.click('.pane.focused .composer .send-btn[aria-label="Send"]');
        await sleep(600);
      };
      const question = () => p.eval(`(() => {
        const m = ${one('.modal:has(.dialog-body)')};
        return m && { title: m.querySelector('h2').textContent, text: m.querySelector('.dialog-text').textContent, buttons: [...m.querySelectorAll('.dialog-actions button')].map((b) => b.textContent.trim()),
          over: [m.scrollWidth - m.clientWidth, Math.round(m.getBoundingClientRect().bottom - innerHeight)] };
      })()`);
      const answer = async (yes) => { await p.click(yes ? '.dialog-actions button[type=submit]' : '.dialog-actions button[type=button]'); await sleep(600); };
      const said = () => p.eval(`[...document.querySelectorAll('.toast')].map((t) => { const m = t.querySelector('.toast-msg'); return { words: m.textContent, whole: m.scrollWidth <= m.clientWidth && m.scrollHeight <= m.clientHeight + 1 }; })`);
      const quiet = async () => { await p.eval(`document.querySelectorAll('.toast-x[aria-label=Dismiss]').forEach((b) => b.click())`); await sleep(300); };

      // From the chat's options: the question, and "Cancel" leads back to them.
      const first = await chat('Greenhouse plan');
      await pick('YOLO');
      await p.shot(`${SHOTS}/yolo-question-${w}-${theme}.png`);
      const q = await question();
      check(q?.title === 'Turn on YOLO for this chat?' && q.buttons.join() === 'Cancel,Turn on YOLO' && q.over.every((px) => px <= 0), `${at}: the question names what it is about, and its button says what it does`, q);
      check(!!q && q.text.split(/[.!?](?:\s|$)/).filter(Boolean).length <= 2 && !/Automatic|Ask me|Startup/.test(q.text), `${at}: two sentences, and no mode in them that isn't there`, q?.text);
      check(/deletes files/.test(q?.text) && /saved passwords/.test(q?.text) && /wipe the computer stays blocked/.test(q?.text), `${at}: it says what YOLO may do and what stays blocked`, q?.text);
      await answer(false);
      await p.shot(`${SHOTS}/yolo-cancel-${w}-${theme}.png`);
      const back = await p.eval(`(() => { const o = ${one(OPTS)}, s = o?.querySelector('.perm-seg'), r = s?.getBoundingClientRect(); return { open: !!s, inView: !!r && r.top >= 0 && r.bottom <= innerHeight, focus: !!o?.contains(document.activeElement), on: s?.querySelector('[aria-checked=true] .menu-label')?.textContent }; })()`);
      check(back.open && back.inView && back.focus && back.on === 'Default' && await mode(first) === 'default', `${at}: "Cancel" leads back to where the choice was made, and nothing has changed`, back);

      await pick('YOLO');
      await answer(true);
      await p.shot(`${SHOTS}/yolo-on-${w}-${theme}.png`);
      check(await mode(first) === 'auto' && await p.eval(`[...document.querySelectorAll('.pane.focused .yolo-badge, .pane.focused .title-yolo')].some((e) => e.getClientRects().length)`), `${at}: "Turn on YOLO" turns it on, and the chat's header shows it`);
      check(!(await said()).length, `${at}: nothing repeats what was just read and agreed to`, await said());
      await quiet();

      // Explained in this chat already: on with one tap, and the options that show it stay open.
      await pick('Default');
      await pick('YOLO');
      check(!await question() && await mode(first) === 'auto' && await p.eval(`!!${one(OPTS)}`) && !(await said()).length, `${at}: the second time in the same chat there is no question, and the menu shows it by itself`);
      await p.key('Escape', 'Escape', 0, 27);
      await sleep(400);

      // A tap beside "Ask me" in another chat never switches everything off.
      const second = await chat('Watering plan');
      await pick('YOLO');
      check(!!await question() && await mode(second) === 'default', `${at}: another chat asks again before YOLO goes on`);
      if (await question()) await answer(false);
      await p.key('Escape', 'Escape', 0, 27);
      await sleep(400);

      // As a command: "Cancel" leads back to the message box; without a question a short notice, readable in full.
      await ws.rpc('update_session', { session_id: second, permission: 'default' });
      await sleep(300);
      await quiet();
      await command('/yolo');
      const asked = !!await question();
      if (asked) await answer(false);
      check(asked && await p.eval(`document.activeElement === ${one(INPUT)}`) && await mode(second) === 'default', `${at}: after /yolo, "Cancel" leads back to the message box`);
      await command('/yolo');
      if (await question()) await answer(true);
      await command('/yolo');
      check(await mode(second) === 'default', `${at}: /yolo turns it off again`);
      await quiet();
      await command('/yolo');
      await p.shot(`${SHOTS}/yolo-notice-${w}-${theme}.png`);
      const notice = await said();
      check(await mode(second) === 'auto' && notice.length === 1 && notice[0].words === 'YOLO is on: it works without asking you.' && notice[0].whole, `${at}: on by command without a question, one short notice says so in full`, notice);
      await quiet();

      // A server that can't protect commands goes on asking: the question says so.
      const kernel = (await ws.rpc('mock_security', { complete: false })).result;
      await p.eval(`__mod('lib/freedom.ts').then((m) => m.acceptChatFreedom(${JSON.stringify(kernel)}))`);
      await chat('Seed list');
      await pick('YOLO');
      const capped = await question();
      await p.shot(`${SHOTS}/yolo-capped-${w}-${theme}.png`);
      check(/For now this server still asks before each command: it can’t protect them fully\.$/.test(capped?.text), `${at}: where YOLO can't take effect yet, the question says that it goes on asking`, capped);
      if (capped) await answer(false);
      check(p.errors.length === 0, `${at}: no errors`, p.errors);
      await p.close();
      ws.close?.();
    }
  }
  finish();
});
