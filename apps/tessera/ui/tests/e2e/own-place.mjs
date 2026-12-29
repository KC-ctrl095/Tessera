// My message goes to its place once, as it is sent. It stays there while the agent is waited for and when the answer
// begins: also in a chat longer than a page, where the oldest rows leave as the message arrives. The newest message
// found by search stands at the end of the chat, not over an empty half of the screen, once the keyboard is gone.
import { check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const PANE = ".pane.focused .transcript";
const ANSWER = `The lower bed gets water from three places at once, and the drainage was planned for one of them.

1. **Roof run-off.** The downspout on the shed's west side ends about 40 cm above the bed.
2. **The slope.** The lawn falls 6 cm per metre toward the bed.
3. **The timer.** It still runs the summer programme, whether it rained or not.

Roots need air as much as water. When the soil is full for more than two days, the fine roots die back first.`;

run(async () => {
  await mock("/__mock/reset");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Own place");
  const chat = async (title, turns) => (await mock("/__mock/draw-chat", { title, turns: Array.from({ length: turns }, (_, i) => ({ q: `Why does the lower bed stay wet, part ${i + 1}?`, answer: ANSWER })) })).session.id;
  for (const [tag, w, h, touch, dpr] of [["desktop", 1440, 900, false, 1], ["small window", 760, 480, false, 1], ["phone", 412, 915, true, 2.625], ["cover", 344, 882, true, 2.8]]) {
    await p.viewport(w, h, touch, dpr);
    for (const [name, turns, picture] of [["a short chat", 3], ["a chat longer than a page", 40], ["…with a picture", 40, true]]) {
      const id = await chat("Garden", turns), said = `What do I do first, ${tag}, ${name}?`;
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`[...document.querySelectorAll('${PANE} .msg-user')].at(-1)?.textContent.includes('part ${turns}?')`, 15000);
      await sleep(700);
      // Where my message stands in every frame, once the page has had its say in it (an observer made later is told
      // later), from its first one until the answer has begun. (Then a long answer takes the view along.)
      const at = await p.eval(`(async () => {
        const send = await __mod('lib/send.ts'), { workspace } = await __mod('lib/workspace.ts');
        const t = document.querySelector('${PANE}'), out = [], c = document.createElement('canvas');
        c.width = 300; c.height = 200; c.getContext('2d').fillRect(0, 0, 300, 200);
        const content = [{ type: 'text', text: ${JSON.stringify(said)} }];
        if (${!!picture}) content.unshift({ type: 'image', mime: 'image/png', data: c.toDataURL('image/png').split(',')[1] });
        void send.sendMessage('${id}', { content, files: [], paneId: workspace.focused() });
        for (let begun = 0, end = performance.now() + 9000; performance.now() < end && (!begun || performance.now() - begun < 100);) {
          await new Promise((drawn) => requestAnimationFrame(() => { const o = new ResizeObserver(() => { o.disconnect(); drawn(); }); o.observe(t); }));
          const mine = [...t.querySelectorAll('.msg-user')].findLast((m) => m.textContent.includes(${JSON.stringify(said)}));
          if (mine) out.push(Math.round(mine.getBoundingClientRect().top - t.getBoundingClientRect().top));
          if (!begun && mine && [...t.querySelectorAll('.work-stream')].some((e) => e.textContent.trim())) begun = performance.now();
        }
        return out;
      })()`);
      const places = at.filter((y, i) => i && Math.abs(y - at[i - 1]) > 1);
      check(at.length > 20 && !places.length, `${tag}, ${name}: my message has its place at once and keeps it`, { first: at[0], places, frames: at.length });
    }
  }

  await p.viewport(344, 882, true, 2.8);
  const id = await chat("Found", 40), seq = Math.max(...await p.eval(`(async () => { const [w, s] = [await __mod('lib/workspace.ts'), await __mod('lib/store.ts')]; w.openSession('${id}', { pane: w.workspace.focused() }); await s.loadSession('${id}', false); return s.state.sessions['${id}'].entries.filter((e) => e.kind === 'user').map((e) => e.seq); })()`));
  await sleep(700);
  await p.viewport(344, 400, true, 2.8);
  await sleep(300);
  await p.eval(`(async () => { const [w, u] = [await __mod('lib/workspace.ts'), await __mod('lib/ui.ts')]; u.setJumpTarget({ paneId: w.workspace.focused(), sessionId: '${id}', seq: ${seq} }); })()`);
  await p.waitFor(`document.querySelector('${PANE} [data-seq="${seq}"].flash')`, 8000);
  // (Something over it is drawn a little taller than it was thought to be, as when an older row is first drawn.)
  await p.eval(`(() => { document.querySelector('${PANE} [data-seq="${seq}"]').closest('.item').previousElementSibling.style.paddingTop = '4px'; })()`);
  await sleep(300);
  await p.viewport(344, 882, true, 2.8);
  await sleep(500);
  const end = await p.eval(`(() => { const t = document.querySelector('${PANE}'), rows = [...t.querySelectorAll('.item')].filter((e) => e.offsetHeight); return { empty: Math.round(t.getBoundingClientRect().bottom - rows.at(-1).getBoundingClientRect().bottom), top: t.scrollTop, room: t.querySelector('.transcript-inner').style.minHeight }; })()`);
  check(end.empty < 40, "the newest message, found with the keyboard up: no empty screen under it when that goes", end);

  check(!p.errors.length, "no page errors", p.errors.slice(0, 5));
  finish();
});
