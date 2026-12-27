// Motion is only paint on the compositor. A still preference also applies to script.
import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const composer = '.pane.focused .composer textarea';
const newMenu = '.tb-new-more';
const q = (s) => `document.querySelector(${JSON.stringify(s)})`;
const ws = (p, s) => p.eval(`__mod('lib/workspace.ts').then(m => { ${s} })`);
const reduce = (p, value) => p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, 'Motion check');
  await ws(p, `m.openSession('ses_7d3a91e5c4b2', { pane: m.workspace.focused() });`);
  await p.waitFor(q(composer));
  await p.eval(`${q(composer)}.focus()`);
  await p.type('A first line');
  const before = await p.eval(`${q(composer)}.offsetHeight`);
  await p.type('\nOne more line\nAnd another');
  const sizes = await p.eval(`(async()=>{
    const t = ${q(composer)}, f = t.parentElement;
    const read = () => [t.offsetHeight, f.offsetHeight, f.getAnimations().length];
    const sizes = [read()];
    for (let i = 0; i < 6; i++) { await new Promise(requestAnimationFrame); sizes.push(read()); }
    return sizes;
  })()`);
  check(sizes[0][0] > before && sizes.every(([t, f, n]) => t === sizes[0][0] && Math.abs(f - t) <= 1 && n === 0), 'the composer commits both heights once, with no animated layout', sizes);

  await p.eval(`${q(newMenu)}.click()`);
  const menu = await p.eval(`(() => {
    const [a] = ${q('.menu-pop')}.getAnimations();
    return a && [a.effect.getTiming().duration, Object.keys(a.effect.getKeyframes()[0]).filter(k=>['transform','opacity'].includes(k))];
  })()`);
  check(menu?.[0] === 160 && menu[1].length, 'menu uses the reveal token and compositor properties', menu);
  await p.key('Escape');

  const runtime = await p.eval(`(async()=>{
    const m = await __mod('lib/motion.ts'), el = document.createElement('div');
    document.body.append(el);
    const a = m.move(el, [{opacity:0},{opacity:1}], '--t-slow');
    const time = a?.effect.getTiming();
    a?.cancel();
    el.style.transitionTimingFunction = 'var(--ease-out)'; // (The built page writes the numbers shorter: compared as the browser reads them.)
    const curve = getComputedStyle(el).transitionTimingFunction;
    const calls = [];
    m.afterMotion(el,'animation','exit','--t',()=>calls.push('own'));
    el.dispatchEvent(new AnimationEvent('animationend',{animationName:'other'}));
    const child = el.appendChild(document.createElement('div'));
    child.dispatchEvent(new AnimationEvent('animationend',{animationName:'exit',bubbles:true}));
    const premature = calls.length;
    el.dispatchEvent(new AnimationEvent('animationend',{animationName:'exit'}));
    await new Promise(resolve => m.afterMotion(el,'transition','transform','--t-fast',()=>{ calls.push('fallback'); resolve(); }));
    el.remove();
    return { time, curve, premature, calls };
  })()`);
  check(runtime.time?.duration === 220 && runtime.time.easing === runtime.curve, 'script uses the travel duration and easing from CSS', runtime);
  check(runtime.premature === 0 && runtime.calls.join(',') === 'own,fallback', 'unrelated end events are ignored, the right event wins, and the missing-event fallback runs once', runtime);

  await ws(p, `m.newChat({beside: true});`);
  await sleep(270);
  const ghost = await ws(p, `m.closePane(m.workspace.focused());
    const g = ${q('.tile-ghost')}; if (!g) return false;
    const a = g.getAnimations().find(a=>a.animationName === 'tile-close');
    a?.finish(); return !!a;`);
  check(ghost, 'closing a tile gives its ghost a named exit');
  check(await p.waitFor(`!${q('.tile-ghost')}`), 'the finished ghost is removed');

  await reduce(p, 'reduce');
  await p.eval(`${q(newMenu)}.click()`);
  const still = await p.eval(`(async()=>{
    const m = await __mod('lib/motion.ts');
    const el = document.createElement('span');
    el.className = 'settle-tiles'; el.style.animationDelay = '250ms';
    el.innerHTML = '<i></i>';
    document.body.append(el);
    let immediate = false;
    m.afterMotion(el,'animation','exit','--t',()=>{ immediate=true; });
    const result = {
      css: getComputedStyle(el).animationDelay, menu: ${q('.menu-pop')}.getAnimations().length,
      js: !m.move(el,[{opacity:0},{opacity:1}],'--t'), scroll:m.scrollBehavior(), immediate,
    };
    el.remove(); return result;
  })()`);
  check(still.css === '0s' && still.menu === 0 && still.js && still.scroll === 'auto' && still.immediate, 'reduced motion clears delays and skips CSS motion, script motion, scroll and exit waits', still);
  check(await p.eval(`document.documentElement.scrollWidth === innerWidth`), 'no sideways overflow with a menu open');
  check(!p.errors.length, 'no browser errors', p.errors);
  await p.close();
  finish();
});
