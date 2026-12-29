// "Send now" on a waiting message: from its first frames in the chat the message stands where it stays. Its card gives
// the place under the chat up in the same step, not a moment later (components/chat/QueueCards.tsx).
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";
import { hitTarget } from './target-input.mjs';
import { settled } from './still.mjs';

const SID = "ses_2b7e91c04d5a";
const card = (re) => `[...document.querySelectorAll('.pane.focused .qcard:not(.leaving)')].find(c => ${re}.test(c.textContent))`;

run(async () => {
  for (const [label, w, h, mobile] of [["desktop", 1440, 900, false], ["phone", 412, 880, true]]) {
    await mock("/__mock/reset");
    await mock("/__mock/mosaics/reset");
    const p = await device();
    await p.viewport(w, h, mobile, mobile ? 2 : 1);
    await signIn(p, `Still ${label}`);
    await p.theme("dark");
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${SID}', { pane: m.workspace.focused() }))`);
    await sleep(1200);
    const c = await wsClient("Hold");
    await c.rpc("mock_composer", { hold_step: SID });
    await p.waitFor(`document.querySelector('.pane.focused .send-btn.stop')`);
    for (const text of ["Also check the docs folder", "Then run the linter."]) await c.rpc("send", { session_id: SID, content: [{ type: "text", text }], delivery: "follow_up" });
    await p.waitFor(card("/linter/"));
    await sleep(1500);
    // Where the message stands in every frame, as [ms, px from the top], from before the press on.
    await p.eval(`(() => { const out = window.__stands = [], t0 = performance.now();
      const step = () => {
        const b = [...document.querySelectorAll('.pane.focused .msg-user:not([data-seq], .pending)')].find(c => /linter/.test(c.textContent))?.querySelector('.bubble')?.getBoundingClientRect();
        if (b) out.push([performance.now() - t0, b.top]);
        if (performance.now() - t0 < 2500) requestAnimationFrame(step);
      };
      requestAnimationFrame(step); })()`);
    await hitTarget(p, `${card("/linter/")}.querySelector('[aria-label="Send now"]')`, mobile, 'Send now');
    await sleep(2700);
    const s = settled(await p.eval(`window.__stands`));
    check(s.frames > 20 && s.moved <= 2, `${label}: a message sent now stays where it came into the chat`, s);
    check(await p.eval(`document.querySelectorAll('.pane.focused .qcard').length`) === 1, `${label}: …and only the other one still waits under it`);
    await p.shot(`${SHOTS}/queue-still-${label}.png`);
    await c.rpc("mock_composer", { release_step: SID });
    c.close();
    await p.close();
  }
  finish();
});
