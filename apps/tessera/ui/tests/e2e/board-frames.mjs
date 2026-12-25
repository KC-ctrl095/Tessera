// Opening an inline board, from its first attachment to full view.
import { APP, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const open = (p, chat) => p.eval(`__mod('lib/workspace.ts').then(m => { m.openSession('${chat.session.id}', { pane: m.workspace.focused() }); })`);
const board = (html, title = 'Quiet chart') => mock('/__mock/visual-chat', {
  study: true, title, html, answer: 'Here is the chart.\n\n```visual\n{board}\n```\n\nBelow the chart.',
});
const figure = '.pane.focused .md-answer .ivis';
const state = p => p.eval(`(() => {
  const f = document.querySelector('${figure}');
  return { title: f?.querySelector('.ivis-title span')?.textContent, open: f?.querySelector('.figure-open')?.textContent,
    frame: !!f?.querySelector('iframe'), h: f?.querySelector('.ivis-body')?.offsetHeight, loads: window.attached };
})()`);
const tap = p => p.eval(`document.querySelector('${figure} .figure-open').click()`);
const loading = 'tessera.visualLoading';

/** Open in a tile when the app came to a sudden end: at the next start it waits for a press too. */
async function tile(p) {
  const b = await board('<main>Hello</main>', 'Quiet tile'), id = b.boards[0], key = id + ':1';
  await p.eval(`__mod('lib/workspace.ts').then(m => { m.openBoard('${id}', { pane: m.workspace.focused() }); })`);
  await p.waitFor(`document.querySelector('.board-frame.ready iframe')`);
  const pending = () => p.eval(`JSON.parse(localStorage.getItem('${loading}') || '[]')`);
  check((await pending()).includes(key), 'a board that is open in a tile is marked');
  await p.reload();
  await p.waitFor(`document.querySelector('.board-frame.ready iframe')`);
  check(true, 'an ordinary new start opens it again');
  // (The page that goes takes its marks away, a crash wouldn't.)
  await p.eval(`for (const kind of ['pagehide', 'visibilitychange', 'unload']) (kind === 'visibilitychange' ? document : window).addEventListener(kind, () => localStorage.setItem('${loading}', JSON.stringify(['${key}'])))`);
  await p.reload();
  await p.waitFor(`document.querySelector('.board-frame')`);
  await sleep(1500);
  const seen = await p.eval(`({ frame: !!document.querySelector('.board-iframe'), says: document.querySelector('.board-frame .board-note')?.innerText.replace(/\\s+/g, ' ') })`);
  check(!seen.frame && /Quiet tile.*Open$/.test(seen.says ?? ''), 'a tile that was open when the app came to a sudden end waits for Open', seen);
  await p.eval(`document.querySelector('.board-frame .board-note button').click()`);
  await p.waitFor(`document.querySelector('.board-frame.ready iframe')`);
  check((await pending()).includes(key), 'Open starts it');
  await p.eval(`__mod('lib/workspace.ts').then(m => { m.closePane(m.workspace.focused()); })`);
  await sleep(300);
  check(!(await pending()).includes(key), 'closing the tile clears the mark');
}

async function recovery(p) {
  // Simulate the storage left by a terminated app without ever hanging a renderer.
  // One valid report, then no return. Keep the renderer responsive for the lifecycle checks.
  const chat = await board(`<style>body{display:none}</style><script>
    (async () => {
      parent.postMessage({ tessera: 'size', width: innerWidth, height: 96, content: true, narrow: false, clipped: false }, '*');
      await new Promise(() => {});
    })();
  </script>`);
  const key = chat.boards[0] + ':1';
  await p.eval(`localStorage.setItem('${loading}', JSON.stringify(['${key}']))`);
  await p.reload();
  await p.waitFor(`document.querySelector('.workspace')`);
  await p.eval(`(() => {
    window.attached = [];
    new MutationObserver(records => {
      for (const r of records) for (const n of r.addedNodes) {
        const f = n.matches?.('.ivis-frame') ? n : n.querySelector?.('.ivis-frame');
        if (f) attached.push({ title: f.title, pending: JSON.parse(localStorage.getItem('${loading}') || '[]') });
      }
    }).observe(document.body, { childList: true, subtree: true });
  })()`);
  await open(p, chat);
  await p.waitFor(`document.querySelector('${figure} .figure-open')`);
  await sleep(750);
  const before = await state(p);
  const neutral = await p.eval(`(() => {
    const b = document.querySelector('${figure} .figure-open');
    const probe = document.createElement('button'); probe.className = 'btn btn-sm'; b.after(probe);
    const colors = [b, probe].map(el => getComputedStyle(el).color); probe.remove(); return colors;
  })()`);
  check(neutral[0] === neutral[1], 'Open uses neutral button text', neutral);
  check(before.title === 'Quiet chart' && before.open === 'Open' && before.h > 100 && !before.frame && !before.loads.length,
    'a board interrupted at startup keeps its frame but waits for Open', before);
  await tap(p);
  await p.waitFor(`document.querySelector('.inline-full .ivis-frame-box.ready')`);
  const after = await state(p);
  check(after.h === before.h && after.loads.length === 1 && after.loads[0].pending.includes(key), 'Open alone starts the interrupted page without resizing it', after);
  const pending = () => p.eval(`JSON.parse(localStorage.getItem('${loading}') || '[]')`);
  check((await pending()).includes(key), 'a page that reports a size and never returns keeps its mark');
  const visibility = hidden => p.eval(`(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: '${hidden ? 'hidden' : 'visible'}' });
    Object.defineProperty(document, 'hidden', { configurable: true, value: ${hidden} });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.visibilityState; delete document.hidden;
  })()`);
  await visibility(true);
  check(!(await pending()).includes(key), 'hiding the page clears the mark');
  await visibility(false);
  check((await pending()).includes(key), 'showing the page restores the mark');
  await p.eval(`dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))`);
  check(!(await pending()).includes(key), 'pagehide clears the mark without a visibility change');
  await p.eval(`dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
  check((await pending()).includes(key) && (await state(p)).loads.length === 1, 'pageshow restores the mark without reloading the board');
  await p.eval(`document.querySelector('.reader-back').click()`);
  check(!(await pending()).includes(key), 'closing the last frame clears the mark');

  // It draws nothing. Observe a fresh mark, not a seeded one.
  const quiet = await board('<style>body{display:none}</style>', 'No size');
  const id = quiet.boards[0] + ':1';
  await open(p, quiet);
  await p.waitFor(`document.querySelector('${figure} iframe[title="No size"]')`);
  const silent = await state(p);
  check(silent.loads.some(l => l.title === 'No size' && l.pending.includes(id)) && (await pending()).includes(id),
    'a new page is marked before the frame is attached', silent);
  await p.waitFor(`document.querySelector('${figure} .ivis-line')`);
  await sleep(250);
  check((await pending()).includes(id), 'a silent page keeps its mark past the ready deadline');
  await p.eval(`document.querySelector('${figure} .ivis-line .link-btn').click()`);
  await sleep(300);
  check((await pending()).includes(id), 'trying again marks the page anew');
}

async function lostReport(p) {
  const chat = await board('<div style="height:96px">Current balance</div>', 'Balance');
  const frame = `document.querySelector('.ivis[data-board="${chat.boards[0]}"] iframe')`;
  // Drop the first size before it reaches the app. Nothing in this page changes.
  const { identifier } = await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('message', function drop(e) {
    if (e.data?.tessera !== 'size' || e.source !== ${frame}?.contentWindow) return;
    removeEventListener('message', drop, true);
    e.stopImmediatePropagation();
    window.dropped = { source: e.source, ready: ${frame}.parentElement.classList.contains('ready') };
  }, true)` });
  await signIn(p, 'Board frames');
  await p.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  // No board has installed a focus guard in this window yet. Keep typing while the first one arrives.
  const held = [];
  p.on('Fetch.requestPaused', e => held.push(e));
  await p.send('Fetch.enable', { patterns: [{ urlPattern: '*InlineVisual.tsx*' }] });
  await open(p, chat);
  await p.waitFor(`document.querySelector('.md-answer')?.textContent.includes('Below the chart')`);
  await p.eval(`(window.editor = document.querySelector('.pane.focused .composer textarea')).focus()`);
  await p.type('Still');
  for (let i = 0; i < 60 && !held.length; i++) await sleep(100);
  await p.send('Fetch.disable');
  await p.waitFor(`window.dropped && window.dropped.source === ${frame}?.contentWindow`);
  const ready = await p.waitFor(`window.dropped.source === ${frame}?.contentWindow && ${frame}.parentElement.classList.contains('ready')`).catch(() => false);
  const alreadyReady = await p.eval('window.dropped.ready');
  check(!alreadyReady && ready, 'a page whose first size report was dropped becomes ready without a resize or reload', { alreadyReady, ready });
  const before = await p.eval(`document.activeElement === editor && editor.value === 'Still'`);
  await p.eval(`${frame}.focus()`);
  await sleep(150);
  await p.type(' typing');
  const after = await p.eval(`document.activeElement === editor && editor.value === 'Still typing'`);
  check(held.length > 0 && before && after, 'the first board restores focus to the composer already being typed in', { held: held.length, before, after });
}

async function staleWidth(p) {
  const chat = await board(`<p>Rain by month</p><script>
    // Its own reporter never runs: what is posted here is all it says.
    addEventListener('load', e => e.stopImmediatePropagation(), true);
    window.setTimeout = () => 0;
    window.ResizeObserver = class { observe() {} };
    // A frame can run its page before it has a width: the report is too wide for any phone either way.
    parent.postMessage({ tessera: 'size', width: Math.max(innerWidth, screen.width) + 120, height: 96, content: true, narrow: false, clipped: false }, '*');
  </script>`, 'Rainfall');
  const frame = `document.querySelector('.ivis[data-board="${chat.boards[0]}"] iframe')`;
  // Its one report is told by its own numbers: the frame that sent it may have been replaced since.
  await p.eval(`addEventListener('message', function seen(e) {
    if (e.data?.tessera !== 'size' || e.data.height !== 96 || e.origin !== 'null') return;
    window.report = e.data;
    removeEventListener('message', seen);
  })`);
  await open(p, chat);
  await p.waitFor(`window.report?.width > ${frame}?.clientWidth + 100`);
  await sleep(5500);
  const shown = () => p.eval(`(() => {
    const f = ${frame}.closest('.ivis');
    return { ready: !!f.querySelector('.ready'), note: f.querySelector('.ivis-line')?.innerText, wait: !!f.querySelector('.ivis-wait') };
  })()`);
  const late = await shown();
  check(late.ready && !late.wait && !late.note, 'a page whose only report is for another width is shown all the same', late);
  const report = width => p.eval(`dispatchEvent(new MessageEvent('message', { origin: 'null', source: ${frame}.contentWindow, data: { ...window.report, width: ${width} } }))`);
  await report(`${frame}.clientWidth`);
  await p.waitFor(`${frame}?.closest('.ready')`);
  await p.viewport(344, 882, true);
  await report('window.report.width');
  const resized = await shown();
  check(resized.ready && !resized.wait && !resized.note, 'a later stale width keeps the last accepted drawing', resized);
}

async function voice() {
  const p = await device();
  await p.viewport(412, 915, true);
  // Let a cold Vite finish optimizing before pairing the first device.
  await p.goto(APP);
  await p.waitFor(`document.querySelector('#root > *')`, 60000);
  await signIn(p, 'Voice boards');
  // Leave the real host in its starting phase and hold the figure chunk until after the tap.
  const held = [];
  p.on('Fetch.requestPaused', e => held.push(e));
  await p.send('Fetch.enable', { patterns: [{ urlPattern: '*voice/host.ts*' }, { urlPattern: '*InlineVisual.tsx*' }] });
  await open(p, await board('<p>New chart</p>'));
  await p.waitFor(`document.querySelector('.md-answer')?.textContent.includes('Below the chart')`);
  const opening = () => p.eval(`(() => {
    const a = document.querySelector('.md-answer');
    return a.getBoundingClientRect().top - a.closest('.transcript-inner').getBoundingClientRect().top;
  })()`);
  const first = await opening();
  await p.eval(`document.querySelector('[aria-label="Start voice conversation"]').click()`);
  for (let i = 0; i < 60 && !held.some(e => e.request.url.includes('voice/host.ts')); i++) await sleep(100);
  check(held.some(e => e.request.url.includes('voice/host.ts')), 'conversation is starting before the board arrives');
  for (const { requestId, request } of held) if (request.url.includes('InlineVisual')) await p.send('Fetch.continueRequest', { requestId });
  await p.waitFor(`document.querySelector('${figure} .figure-open')`);
  await sleep(750);
  const settled = await opening();
  check(Math.abs(settled - first) <= 1, 'the placed board’s empty tool row never moves the opening paragraph', { first, settled });
  const v = await state(p);
  check(v.title === 'Quiet chart' && v.open === 'Open' && v.h > 100 && !v.frame,
    'a placed board waits for Open while this pane is in a conversation', v);
  await tap(p);
  await p.waitFor(`document.querySelector('.inline-full .ivis-frame-box.ready')`);
  check((await state(p)).h === v.h, 'Open draws it in full view and keeps the slot in the chat');
  await p.eval(`document.querySelector('.reader-back').click()`);
  await p.key('Escape');
  await p.waitFor(`document.querySelector('${figure} .ivis-frame-box.ready')`);
  await sleep(400);
  const drawn = await state(p), top = await opening();
  check(drawn.h > 0 && drawn.h <= v.h && Math.abs(top - settled) <= 1, 'back at idle the chart draws in its place, as tall as it is', { drawn, was: v.h, top, settled });
  check(!p.errors.length, 'no page errors during voice', p.errors);
  await p.close();
}

async function sound(p) {
  await p.viewport(344, 882, true);
  const chat = await board(`<p>Sound sample</p><script>
    // A few voiced syllables. Play them and send the same samples to the test microphone.
    const ctx = new AudioContext(), src = ctx.createBufferSource();
    src.buffer = ctx.createBuffer(1, 16000, 16000);
    const pcm = src.buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / 16000, a = 2 * Math.PI * (130 * t + 18 * t * t);
      pcm[i] = (.12 + .06 * Math.sin(8 * Math.PI * t)) * (Math.sin(a) + .6 * Math.sin(4 * a) + .4 * Math.sin(9 * a));
    }
    src.connect(ctx.destination);
    src.onended = () => parent.postMessage({ played: true }, '*');
    ctx.resume().then(() => { parent.postMessage({ pcm }, '*'); src.start(); });
  </script>`, 'Sound sample');
  const messages = `__mod('lib/store.ts').then(m => m.state.sessions['${chat.session.id}'].entries.filter(e => e.kind === 'user').map(e => e.content[0].text))`;
  await p.eval(`__mod('lib/store.ts').then(m => m.call({method:'mock_voice', params:{stream:true}}))`);
  await p.eval(`(() => {
    window.SpeechRecognition = class {};
    navigator.mediaDevices.getUserMedia = async () => new MediaStream();
    window.AudioContext = class extends AudioContext {
      createMediaStreamSource() {
        const silence = this.createConstantSource();
        silence.offset.value = 0;
        silence.connect(window.mic = this.createGain());
        silence.start();
        return mic;
      }
    };
    window.say = pcm => {
      const ctx = mic.context;
      if (ctx.state === 'closed') return;
      const src = ctx.createBufferSource();
      src.buffer = ctx.createBuffer(1, pcm.length, 16000);
      src.buffer.copyToChannel(pcm, 0);
      src.connect(mic); src.start();
    };
    addEventListener('message', e => {
      if (e.source !== document.querySelector('.inline-full iframe')?.contentWindow) return;
      if (e.data?.pcm) say(window.sample = e.data.pcm);
      if (e.data?.played) window.played = true;
    });
  })()`);
  await open(p, chat);
  await p.waitFor(`document.querySelector('${figure} iframe[title="Sound sample"]')`);
  await p.click('[aria-label="Start voice conversation"]');
  const listening = `document.querySelector('.voice-status[data-mic][data-phase="listening"]')`;
  await p.waitFor(listening);
  await sleep(500);
  const before = await p.eval(messages);
  await tap(p);
  await p.waitFor(`window.played && !!window.sample`);
  const note = 'Listening paused while the board is open';
  check(await p.eval(`document.querySelector('.voice-label')?.textContent === '${note}' && !document.querySelector('.voice-status[data-mic]')`), 'voice status explains why listening paused');
  const status = await p.eval(`(() => {
    const label = document.querySelector('.inline-full [role="status"]');
    return { text: label?.textContent, height: label?.offsetHeight, overflow: label && label.scrollWidth - label.clientWidth };
  })()`);
  check(status.text === note && status.height > 0 && status.height < 64 && !status.overflow, 'the pause fits in two lines above the open board', status);
  await p.waitFor(`${messages}.then(words => words.length > ${before.length})`, 4000).catch(() => {});
  const during = await p.eval(messages);
  const sent = await p.eval(`__mod('lib/store.ts').then(m => m.call({method:'mock_voice',params:{}})).then(v => v.requests.some(r => ['transcribe','listen_audio'].includes(r.method)))`);
  check(!sent && during.length === before.length, 'sound played by the board sends neither audio nor a message', { sent, before, during });
  await p.click('.reader-back');
  await p.waitFor(listening);
  await p.eval('say(sample)');
  await p.waitFor(`${messages}.then(words => words.length > ${during.length})`);
  const after = await p.eval(messages);
  check(after.length === before.length + 1 && after.at(-1).includes('story about the moon'), 'the same sound as a spoken phrase after closing is accepted once', after);
  await p.click('[aria-label="End voice conversation"]');
}

async function neighbour(p) {
  await p.viewport(1920, 1080);
  const a = await board('<p>Budget</p>', 'Budget');
  const b = await board('<p>Rainfall</p>', 'Weather');
  await open(p, a);
  await p.waitFor(`document.querySelector('${figure} .ready iframe[title="Budget"]')`);
  const start = `document.querySelector('[aria-label="Start voice conversation"]').click()`;
  const listening = `document.querySelector('.voice-status[data-mic][data-phase="listening"]')`;
  const paused = `!document.querySelector('.voice-status[data-mic]') && document.querySelector('.voice-label')?.textContent === 'Listening paused while the board is open'`;
  await p.eval(start);
  await p.waitFor(listening);
  await p.eval(`__mod('lib/workspace.ts').then(m => {
    attached.length = 0;
    m.openSession('${b.session.id}', { beside: true });
  })`);
  await p.waitFor(`document.querySelector('${figure}[data-board="${b.boards[0]}"] .figure-open')`);
  await sleep(750);
  const other = await state(p);
  check(other.open === 'Open' && !other.frame && !other.loads.length && !!await p.eval(listening),
    'a conversation blocks automatic board loads even in a neighbouring chat', other);
  await tap(p);
  await p.waitFor(`document.querySelector('.inline-full .ready iframe[title="Weather"]')`);
  check(await p.eval(`${paused} && document.querySelector('.inline-full [role="status"]')?.textContent === document.querySelector('.voice-label').textContent`),
    'opening the neighbouring board pauses the listening pane and explains it in both panes');
  await p.eval(`document.querySelector('.reader-back').click()`);
  await p.waitFor(listening);
  const tile = await p.eval(`__mod('lib/workspace.ts').then(m => m.openBoard('${b.boards[0]}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('.board-frame')`);
  await sleep(600);
  check(await p.eval(`!document.querySelector('.board-iframe') && !!${listening}`), 'a board tile also waits for a tap during voice');
  await p.eval(`document.querySelector('.board-frame .board-note button')?.click()`);
  await p.waitFor(`document.querySelector('.board-iframe')`);
  check(await p.eval(paused), 'opening the board tile pauses listening');
  await p.eval(`__mod('lib/workspace.ts').then(m => m.closePane('${tile}'))`);
  await p.waitFor(listening);
  await p.waitFor(`document.querySelector('${figure} .figure-open')`);
  await tap(p);
  await p.waitFor(`document.querySelector('.inline-full .ready iframe')`);
  await p.key('Escape');
  const back = await p.eval(`({ open: !!document.querySelector('.inline-full'), calling: !!document.querySelector('.voice-status') })`);
  check(!back.open && back.calling, 'Escape closes the full view before ending the conversation', back);
  await p.eval(`document.querySelector('.reader-back')?.click()`);
  await p.key('Escape');
  await p.waitFor(`!document.querySelector('.voice-status') && document.querySelector('${figure} .ready iframe')`);
}
async function controls(p) {
  await p.viewport(344, 882, true);
  await open(p, await board('<script>parent = { postMessage() {} };</script><div style="height:1400px">Quarterly results</div>', 'Quarterly results'));
  await p.waitFor(`document.querySelector('${figure} iframe[title="Quarterly results"]')`);
  await sleep(700);
  check(await p.eval(`!!document.querySelector('${figure} .ready')`), 'the reporter still measures when the board replaces parent');
  await tap(p);
  await p.waitFor(`document.querySelector('.inline-full iframe')`);
  await sleep(700);
  const fixed = await p.eval(`(() => {
    const bar = document.querySelector('.figure-bar'), scroller = document.querySelector('.figure-scroll');
    scroller.scrollTop = 600;
    return { text: bar.textContent, top: bar.getBoundingClientRect().top, scroll: scroller.scrollTop, overflow: bar.scrollWidth - bar.clientWidth };
  })()`);
  check(fixed.top >= 0 && fixed.scroll > 0 && !fixed.overflow && fixed.text.includes('Quarterly results') && fixed.text.includes('From the agent'),
    'the narrow full view keeps title and source in its bar above the scrolling page', fixed);
  await p.eval(`document.querySelector('.inline-full iframe').focus()`);
  check(await p.eval(`document.activeElement.matches('.inline-full iframe')`), 'the board has focus before Escape');
  // Chromium can lose the key acknowledgement when its target frame disappears.
  await Promise.race([p.key('Escape'), sleep(200)]);
  await sleep(150);
  check(await p.eval(`!document.querySelector('.inline-full')`), 'Escape still works when the board replaces parent');
  await p.eval(`document.querySelector('.reader-back')?.click()`);
  await p.viewport(1440, 900);
  await open(p, await board('<p>Current totals</p>', 'Current totals'));
  await p.waitFor(`document.querySelector('${figure} .ready iframe[title="Current totals"]')`);
  const keepsFocus = dx => p.eval(`(async () => {
    const f = document.querySelector('${figure} iframe'), box = document.querySelector('.pane.focused textarea, .pane.focused [contenteditable="true"]');
    box.focus();
    f.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    f.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, movementX: ${dx} }));
    f.focus();
    await new Promise(resolve => setTimeout(resolve, 100));
    return document.activeElement === box;
  })()`);
  check(await keepsFocus(0), 'a frame moving under a resting pointer cannot take the keyboard');
  check(!await keepsFocus(4), 'moving over a board lets it receive focus');
}
/** What is typed goes where the reader pressed: into a field of a visual, or on in the message box. */
async function fields(p, by) {
  const box = '.pane.focused .composer textarea';
  await p.eval(`window.said = ''; addEventListener('message', e => { if (typeof e.data?.said === 'string') said = e.data.said; })`);
  const html = `<style>body { margin: 0 } button, body > input, label { display: block; width: 200px; height: 60px }</style><button>Plant</button><input><label>How many <input id="two" style="width:60px"></label><button id="add">Add a row</button>
    <script>const say = (name, el) => el.oninput = () => parent.postMessage({ said: name + el.value }, '*');
      const first = document.querySelector('body > input'); say('', first); say('two ', two);
      // Slow, as a big drawing on a small phone is, and it wants the keyboard back: three times.
      let again = 0;
      first.onfocus = () => { const t = performance.now(); while (performance.now() - t < 40); };
      first.onpointerdown = () => again = 3;
      first.onblur = () => again-- > 0 && setTimeout(() => first.focus(), 20);
      add.onclick = () => { const row = document.body.appendChild(document.createElement('input')); say('row ', row); row.focus(); };</script>`;
  await open(p, await board(html, 'Garden'));
  await p.waitFor(`document.querySelector('${figure} .ready iframe[title="Garden"]')`);
  await p.eval(`document.querySelector('${figure}').scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(500);
  const at = await p.eval(`(() => { const r = document.querySelector('${figure} iframe').getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
  const press = async y => { await p[by](at.x + 40, at.y + y); await sleep(300); };
  const type = async (key, code, n) => { await p.key(key, code, 0, n); await sleep(200); return p.eval(`({ said, box: document.querySelector('${box}').value, on: document.activeElement?.tagName })`); };
  const write = async () => { await p.eval(`document.querySelector('${box}').focus()`); await type('h', 'KeyH', 72); };
  await write();
  await press(90);
  let now = await type('7', 'Digit7', 55);
  check(now.said === '7' && now.box === 'h', `${by}: a field in a visual that is pressed gets what is typed, though the message box was being written in`, now);
  await press(90);
  now = await type('5', 'Digit5', 53);
  check(now.said === '75' && now.box === 'h', `${by}: …and keeps it when pressed again`, now);
  await write();
  now = await type('i', 'KeyI', 73);
  check(now.said === '75' && now.box === 'hhi', `${by}: back in the message box it is written in there, though the field wants the keyboard back`, now);
  await press(150);
  now = await type('3', 'Digit3', 51);
  check(now.said === 'two 3' && now.box === 'hhi', `${by}: the words of a field are its own too`, now);
  await write();
  await press(30);
  now = await type('j', 'KeyJ', 74);
  check(now.said === 'two 3' && now.box === 'hhihj' && now.on === 'TEXTAREA', `${by}: a button in a visual takes nothing from the message box`, now);
  await press(210);
  now = await type('4', 'Digit4', 52);
  check(now.said === 'row 4' && now.box === 'hhihj', `${by}: a field that a button opens there is written in`, now);
  await p.eval(`document.querySelector('.reader-back')?.click()`);
}

run(async () => {
  await mock('/__mock/reset');
  await voice();
  await mock('/__mock/mosaics/reset');
  const p = await device();
  await p.viewport(412, 915, true);
  await lostReport(p);
  await tile(p);
  await recovery(p);
  await staleWidth(p);
  await controls(p);
  await fields(p, 'mouse');
  await p.viewport(412, 915, true);
  await fields(p, 'tap');
  await sound(p);
  await neighbour(p);
  check(!p.errors.length, 'no page errors', p.errors);
  await p.close();
  finish();
});
