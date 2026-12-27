// Presence is a visible, focused heartbeat, never a hidden-page poll.
import { APP, check, device, finish, mock, signIn, run, sleep } from './cdp.mjs';

run(async () => {
  await mock('/__mock/reset');
  const p = await device();
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.__presenceCalls = [];
    window.__visible = true; window.__focused = true;
    Object.defineProperty(document, 'visibilityState', { get: () => window.__visible ? 'visible' : 'hidden' });
    document.hasFocus = () => window.__focused;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function(data) {
      try {
        const r = JSON.parse(data);
        if (r.method === 'notification_presence') {
          window.__presenceCalls.push(r.params);
          if (!r.params.active && window.__presenceFailures > 0) {
            window.__presenceFailures--;
            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({id:r.id,error:{code:'transport',message:'Temporary connection loss'}})})));
            return;
          }
        }
      } catch {}
      return send.call(this, data);
    };
    // Only the fifteen-second heartbeat is accelerated, not app/network time.
    const interval = window.setInterval;
    window.setInterval = (f, ms, ...args) => interval(f, ms === 15000 ? 100 : ms, ...args);
  })()` });
  await p.goto(APP);
  await signIn(p, 'Presence device');
  await p.waitFor(`document.querySelector('.workspace') && window.__presenceCalls.length >= 2`, 15000);
  check(await p.eval(`__presenceCalls.at(-1).active === true`), 'visible and focused sends presence and refreshes it');
  await p.eval(`__presenceFailures = 2; __visible = false; document.dispatchEvent(new Event('visibilitychange'))`);
  await p.waitFor(`__presenceCalls.filter(c => !c.active).length >= 3`);
  check(await p.eval(`__presenceCalls.at(-1).active === false && __presenceFailures === 0`), 'failed inactive transition retries until acknowledged');
  const hidden = await p.eval(`__presenceCalls.length`);
  await sleep(600);
  check(await p.eval(`__presenceCalls.length`) === hidden, 'no heartbeat while hidden across six accelerated periods');
  await mock('/__mock/drop');
  await p.waitFor(`__presenceCalls.length > ${hidden}`);
  check(await p.eval(`__presenceCalls.at(-1).active === false`), 'a hidden reconnect reannounces inactive presence');
  await sleep(200);
  const reconnected = await p.eval(`__presenceCalls.length`);
  await sleep(500);
  check(await p.eval(`__presenceCalls.length`) === reconnected, 'successful inactive retry stops hidden polling again');
  await p.eval(`__visible = true; __focused = false; document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('blur'))`);
  await sleep(400);
  check(await p.eval(`__presenceCalls.length`) === reconnected, 'visible but unfocused does not poll');
  await p.eval(`__focused = true; window.dispatchEvent(new Event('focus'))`);
  await p.waitFor(`__presenceCalls.length > ${reconnected + 1}`);
  check(await p.eval(`__presenceCalls.at(-1).active === true`), 'focus resumes immediate presence and heartbeat');
  const [first, second] = ['ses_7d3a91e5c4b2', 'ses_6f2c0a9d3e18'];
  await p.eval(`__mod('lib/workspace.ts').then(m => { m.openSession('${first}'); m.openSession('${second}', { beside: true }); })`);
  await p.waitFor(`document.querySelectorAll('.pane').length === 2 && __presenceCalls.at(-1).session_ids.length === 2`);
  check(await p.eval(`JSON.stringify(__presenceCalls.at(-1).session_ids) === ${JSON.stringify(JSON.stringify([second, first]))}`), 'every chat on the screen counts as looked at, the focused one first', await p.eval(`__presenceCalls.at(-1)`));
  await p.close(); await finish();
});
