// Sample the actual CSS animations of the plan opening in the conversation, at eight evenly
// spaced points, for review filmstrips. The card above the composer is gone: the line opens in place.
import path from 'node:path';
import { check, device, finish, mock, run, signIn } from './cdp.mjs';
import { head, seedGoal } from './goal-scenes.mjs';

const out = process.env.SHOT_DIR;
const pane = '.pane.focused';
const el = (s) => `document.querySelector('${pane} ${s}')`;
const H = `document.querySelector('${head}')`;
const details = '.goal-details';
const positions = (p) => p.eval(`[${H}, ${el('.transcript')}, ${el('.composer')}].map(e => e.getBoundingClientRect().top)`);

async function record(p, name, start) {
  const before = await positions(p);
  const motion = await p.eval(`new Promise((resolve, reject) => {
    ${start};
    const end = performance.now() + 3000;
    function sample() {
      const as = [${el(details)}].flatMap(e => e?.getAnimations() ?? []);
      if (as.length) {
        window.goalFrames = as;
        as.forEach(a => { a.pause(); a.currentTime = 0; });
        resolve(as.map(a => ({ key: a.animationName ?? a.transitionProperty, ms: a.effect.getTiming().duration,
          props: [...new Set(a.effect.getKeyframes().flatMap(f => Object.keys(f)))].filter(k => ['opacity', 'transform'].includes(k)) })));
      } else if (performance.now() < end) requestAnimationFrame(sample);
      else reject(new Error('No plan motion'));
    }
    sample();
  })`);
  const ink = motion.find(m => m.key === 'reveal');
  check(ink?.ms === 160 && ink.props.includes('opacity'), `${name}: the checks fade in over 160 ms`, motion);
  const duration = Math.max(...motion.map(x => x.ms));
  let drift = 0;
  const opacity = [];
  for (let i = 0; i < 8; i++) {
    const time = i * duration / 7;
    await p.eval(`Promise.all(window.goalFrames.map(a => { a.currentTime = ${time}; return a.ready; })).then(() => true)`);
    const now = await positions(p);
    drift = Math.max(drift, ...now.map((y, j) => Math.abs(y - before[j])));
    opacity.push(await p.eval(`Number(getComputedStyle(${el(details)}).opacity)`));
    if (out) await p.shot(path.join(out, `${name}-${i}.png`), { x: 0, y: 0, width: 412, height: 915 });
  }
  await p.eval('window.goalFrames.forEach(a => a.finish())');
  check(drift < 1, `${name}: the pressed line, the view and the composer are fixed through all eight frames`, { drift });
  check(opacity[0] === 0 && opacity.at(-1) === 1 && opacity.slice(1, -1).every(o => o > 0 && o < 1), `${name}: the ink fades over the whole animation`, opacity);
  check((await positions(p)).every((y, j) => Math.abs(y - before[j]) < 1), `${name}: still fixed after settling`);
}

run(async () => {
  await mock('/__mock/reset');
  const p = await device();
  await p.viewport(412, 915, true, 2.625);
  await signIn(p, 'Goal motion');
  await p.theme('dark');
  await seedGoal(p, 'done');
  // The plan preloads its checks; wait for that here, as a cold dev-server transform is slower than any build.
  await p.eval(`Promise.all([document.fonts.ready, __mod('components/chat/GoalView.tsx')]).then(() => true)`);
  await record(p, 'plan-open', `${H}.click()`);
  // Closing takes the details out of the reading order at once, without a fade out.
  const before = await positions(p);
  await p.eval(`${H}.click()`);
  check(await p.eval(`!${el(details)} && ${H}.getAttribute('aria-expanded') === 'false'`), 'plan-close: the details leave at once');
  check((await positions(p)).every((y, j) => Math.abs(y - before[j]) < 1), 'plan-close: the line, the view and the composer stay put');
  check(!p.errors.length, 'no browser errors', p.errors);
  await p.close();
  finish();
});
