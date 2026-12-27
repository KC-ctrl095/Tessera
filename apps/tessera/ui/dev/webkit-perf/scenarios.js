(async () => {
  if (window.__perfStarted) return;
  window.__perfStarted = true;
  const post = (type, extra = {}) => window.webkit.messageHandlers.perf.postMessage(JSON.stringify({ type, ...extra }));
  try {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const until = async (f, name, timeout = 20000) => { const end = performance.now() + timeout; while (!f()) { if (performance.now() > end) throw Error('timeout ' + name); await sleep(50); } };
    if (!localStorage.getItem('tessera.token')) {
      const pair = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '123456', device_name: 'Private performance fixture' }) }).then(r => r.json());
      if (!pair.token) throw Error('mock pairing failed');
      localStorage.setItem('tessera.token', JSON.stringify(pair.token));
      localStorage.setItem('tessera.prefs', JSON.stringify({ theme: 'dark', tourDone: true }));
      location.reload(); return;
    }
    await until(() => document.querySelector('.workspace'), 'app ready');
    await document.fonts.ready;
    const sock = new WebSocket(location.origin.replace('http', 'ws') + '/api/ws?token=' + encodeURIComponent(JSON.parse(localStorage.getItem('tessera.token'))));
    await new Promise((r, j) => { sock.onopen = r; sock.onerror = j; });
    let seq = 0; const pending = new Map();
    sock.onmessage = e => { const m = JSON.parse(e.data); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
    const rpc = (method, params) => new Promise((r, j) => { const id = ++seq; pending.set(id, m => m.error ? j(Error(JSON.stringify(m.error))) : r(m.result)); sock.send(JSON.stringify({ id, method, ...(params ? { params } : {}) })); });
    await rpc('hello', { client: 'private perf driver', version: '0' });
    let layoutSeq = 0;
    const layout = async ids => {
      const old = await rpc('get_mosaics');
      await rpc('save_mosaics', { layout: { version: old.version, mosaics: [{ id: 'perf-mosaic', name: 'Performance fixture', layout: 'dwindle', tiles: ids.map((sid, i) => ({ id: 'perf-tile-' + i, ...(sid ? { session_id: sid } : {}) })) }] } });
      layoutSeq++;
      await sleep(1000);
      await until(() => document.querySelectorAll('.workspace .pane').length === ids.length, 'layout ' + ids.length);
    };
    const css = {
      none: '',
      shadows: '*,*::before,*::after{box-shadow:none!important;text-shadow:none!important}',
      transitions: '*,*::before,*::after{transition-property:color,background-color,border-color,opacity,transform!important}',
      gradients: '*,*::before,*::after{background-image:none!important;-webkit-text-fill-color:currentColor!important}',
      effects: '*,*::before,*::after{animation:none!important;filter:none!important;backdrop-filter:none!important}',
      transparent: 'html,body,#root,.app,.workspace,.pane{background-color:transparent!important;background-image:none!important}',
      layer: '.transcript{transform:translateZ(0)}',
      contain: '.transcript-inner{contain:layout style}'
    };
    if (window.__ablation && window.__ablation !== 'none') {
      const style = document.createElement('style'); style.textContent = css[window.__ablation] || window.__ablation; document.head.append(style);
    }
    const results = { label: window.__perfLabel, ablation: window.__ablation, ua: navigator.userAgent, viewport: [innerWidth, innerHeight, devicePixelRatio], longTaskSupported: PerformanceObserver.supportedEntryTypes?.includes('longtask') ?? false, cases: {} };
    const summary = xs => { const s = [...xs].sort((a,b) => a-b); return { n: s.length, p50: s[Math.floor(s.length * .5)] ?? 0, p95: s[Math.floor(s.length * .95)] ?? 0, max: s.at(-1) ?? 0, over33: s.filter(x => x > 33).length, over50: s.filter(x => x > 50).length }; };
    const measure = async (name, action, duration = 5000) => {
      await sleep(500); const frames = [], stalls = [], longs = [], costs = [];
      let last, frame, running = true, ticks = 0;
      const loop = t => { if (last !== undefined) frames.push(t-last); last = t; if (running) frame = requestAnimationFrame(loop); };
      frame = requestAnimationFrame(loop);
      let expected = performance.now() + 10;
      const timer = setInterval(() => { const now = performance.now(); if (now - expected > 50) stalls.push(now - expected); expected = now + 10; }, 10);
      let observer;
      if (results.longTaskSupported) { observer = new PerformanceObserver(l => longs.push(...l.getEntries().map(e => e.duration))); observer.observe({ type: 'longtask' }); }
      const start = performance.now();
      let actionError;
      const work = setInterval(() => { const t = performance.now(); try { action?.(ticks++, t-start); } catch (e) { actionError = e; } costs.push(performance.now()-t); }, 16);
      await sleep(duration); clearInterval(work); running = false; cancelAnimationFrame(frame); clearInterval(timer); observer?.disconnect();
      if (actionError) throw actionError;
      if (frames.length < 10) throw Error('invalid run, no rendered frames for ' + name);
      results.cases[name] = { frames: summary(frames), timerStalls: summary(stalls), longTasks: results.longTaskSupported ? summary(longs) : null, actionCost: summary(costs), elapsed: performance.now()-start, framesRaw: frames };
      post('progress', { name, summary: results.cases[name].frames });
    };
    const shot = async name => { if (!window.__perfLabel.includes('shots')) return; window.__shotDone = false; post('shot', { name }); await until(() => window.__shotDone, 'snapshot'); };
    const theme = async t => { document.documentElement.dataset.theme = t; await sleep(400); };
    const click = sel => { const e = document.querySelector(sel); if (!e) throw Error('missing ' + sel); e.click(); };
    const escape = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await layout([null]);
    results.idleAnimations = document.getAnimations().map(a => ({ target: a.effect?.target?.className?.baseVal ?? a.effect?.target?.className, state: a.playState, duration: a.effect?.getTiming().duration }));
    await measure('idle');
    await shot('start-dark'); await theme('light'); await shot('start-light'); await theme('dark');
    const stream = await rpc('create_session', { title: 'Measured long reply' });
    await layout([stream.id]);
    await rpc('mock_stream', { session_id: stream.id, size: 30000, thinking: 0, chunk: [32,32], delay: [10,10], seed: 7 });
    await until(() => document.querySelector('.md.streaming'), 'stream');
    await measure('stream', null, 6500);
    await until(() => !document.querySelector('.send-btn.stop'), 'stream end');
    const transcript = await rpc('mock_transcript_perf', { turns: 750 });
    await layout([transcript.id]);
    await until(() => document.querySelector('.transcript')?.textContent.includes('Newest synthetic message'), 'transcript');
    await sleep(1000);
    const t = document.querySelector('.pane.focused .transcript');
    results.transcript = { height: t.scrollHeight, tools: t.querySelectorAll('.tool').length, items: t.querySelectorAll('.item').length };
    t.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    await measure('scroll', (i) => { t.scrollTop += (i < 155 ? -1 : 1) * 32; }, 5000);
    const textarea = document.querySelector('.pane.focused textarea'); textarea.focus();
    await measure('typing', i => { textarea.value += i % 12 === 11 ? '\n' : 'word '; textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'word ' })); }, 5000);
    textarea.value = ''; textarea.dispatchEvent(new InputEvent('input', { bubbles: true })); textarea.blur();
    await measure('menus', i => { if (i % 32 === 0) click('.pane.focused .model-chip'); if (i % 32 === 8) escape(); if (i % 32 === 16) click('.topbar .tb-new-more'); if (i % 32 === 24) escape(); }, 5000);
    escape();
    const blur = document.createElement('div');
    blur.innerHTML = '<div></div><div></div><div></div>';
    blur.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:800;display:flex;align-items:center;justify-content:space-around';
    for (const panel of blur.children) panel.style.cssText = 'width:24vw;height:50vh;background:rgba(180,180,180,.12);backdrop-filter:blur(24px);border:1px solid #aaa6;border-radius:16px';
    document.body.append(blur);
    await measure('blur', (i, elapsed) => { t.scrollTop -= 24; if (t.scrollTop < 100) t.scrollTop = t.scrollHeight; blur.style.transform = 'translateX(' + Math.sin(elapsed / 500) * 30 + 'px)'; }, 5000);
    blur.remove();
    t.scrollTop = t.scrollHeight;
    await shot('chat-dark'); await theme('light'); await shot('chat-light'); await theme('dark');
    await layout([transcript.id, 'ses_8c1f2a9d4e70', 'ses_7d3a91e5c4b2']);
    const divider = document.querySelector('.divider'); if (!divider) throw Error('missing divider');
    const beforeWidth = document.querySelector('.pane').getBoundingClientRect().width;
    let minWidth = beforeWidth, maxWidth = beforeWidth;
    const vertical = divider.getAttribute('aria-orientation') === 'vertical';
    await measure('resize', i => {
      const key = vertical ? (i % 32 < 16 ? 'ArrowLeft' : 'ArrowRight') : (i % 32 < 16 ? 'ArrowUp' : 'ArrowDown');
      divider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      const w = document.querySelector('.pane').getBoundingClientRect().width;
      minWidth = Math.min(w, minWidth); maxWidth = Math.max(w, maxWidth);
    }, 5000);
    results.resizeRange = [minWidth, maxWidth];
    if (maxWidth - minWidth < 50) throw Error('resize did not change tile widths');
    results.panes = document.querySelectorAll('.workspace .pane').length;
    results.animations = document.getAnimations().map(a => a.effect?.target?.className);
    post('result', { data: results }); sock.close();
  } catch (e) { post('error', { error: e.stack || String(e) }); }
})();
