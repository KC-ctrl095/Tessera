// Opening another tile must not move a reader in a chat that stays visible.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

run(async () => {
  const ws = await wsClient('Keep the reading place');
  const devices = [['desktop', 1440, 900, false, 1], ['fold', 750, 832, true, 2.625]];
  if (process.env.ALL_DEVICES) devices.push(['phone', 412, 915, true, 2.625], ['cover', 344, 882, true, 2.625], ['tablet', 1316, 822, true, 2.25], ['windows', 1536, 816, false, 1.25]);
  for (const [name, w, h, mobile, scale] of devices) for (const theme of ['light', 'dark']) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device();
    try {
      await p.viewport(w, h, mobile, scale); await signIn(p, 'Reading place'); await p.theme(theme);
      const text = Array.from({length: 48}, (_, i) => `Paragraph ${i + 1}. ` + 'Here are a few things to remember for the coming week. '.repeat(5)).join('\n\n');
      const chat = (await ws.rpc('mock_session', {title: 'Reading notes', entries: [{kind: 'user', text: 'What should I remember?'}, {kind: 'assistant', text}]})).result;
      const id = await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${chat.id}', {pane:m.workspace.focused()}))`);
      const el = `document.querySelector('[data-pane-id="${id}"] .transcript')`;
      await p.waitFor(`${el}?.querySelectorAll('.md p').length === 48`);
      await p.eval(`document.fonts.ready`);
      const wheel = await p.eval(`(() => { const t = ${el}, r = t.getBoundingClientRect(), a = t.querySelectorAll('.md p')[24]; return { type:'mouseWheel', x:r.x+r.width/2, y:r.y+r.height/2, deltaX:0, deltaY:Math.round(a.getBoundingClientRect().top-r.top+12) }; })()`);
      await p.send('Input.dispatchMouseEvent', wheel);
      await p.waitFor(`!!${el}.parentElement.querySelector('.jump-latest')`);
      // Let the wheel settle before measuring the reader's paragraph.
      await sleep(300);
      const place = () => p.eval(`(() => { const t = ${el}; return { paragraph: t.querySelectorAll('.md p')[24].getBoundingClientRect().top - t.getBoundingClientRect().top, detached: !!t.parentElement.querySelector('.jump-latest'), gap: t.scrollHeight-t.clientHeight-t.scrollTop }; })()`);
      const before = await place();
      check(before.detached && Math.abs(before.paragraph + 12) <= 3, `${name} ${theme}: reading the middle paragraph`, before);
      await p.eval(`__mod('lib/workspace.ts').then(m => m.newChat({newPane:true}))`);
      await p.waitFor(`document.querySelector('.workspace.multi')`);
      await sleep(550); // Tile movement is finished; read the final geometry.
      if (name !== 'cover' && name !== 'phone') {
        const after = await place();
        check(after.detached && Math.abs(after.paragraph - before.paragraph) <= 3, `${name} ${theme}: the paragraph stays put when a tile opens beside it`, {before, after});
      }
      await p.shot(`${SHOTS}/reading-place-${name}-${theme}.png`);
    } finally { await p.close(); }
  }
  ws.close(); finish();
});
