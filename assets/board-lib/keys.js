// Included last in the trusted head of every page an agent or a note makes, before the page's own scripts. The app takes
// its word for what the person did in the page: whether they pressed there when the keyboard went to it, and which of the
// app's shortcuts they pressed. The page can change any function or getter of the browser's afterwards, so the ones used
// here later are kept as they were, and nothing goes through a function of the page's.
(() => {
  const { apply, getOwnPropertyDescriptor } = Reflect, app = parent, post = app.postMessage.bind(app), page = document, later = setTimeout.bind(window);
  // From the app, in the frame's name (which never leaves the device): a word that proves that it is us, gone before the
  // page's own scripts run, and how the page was looked at that this one enlarges.
  const [word, view] = window.name.split(' ');
  window.name = '';
  if (view) page.documentElement.dataset.view = view;
  const read = (of, name) => { const { get } = getOwnPropertyDescriptor(of.prototype, name); return x => apply(get, x, []); };
  const run = (of, name) => { const f = of.prototype[name]; return (x, ...args) => apply(f, x, args); };
  const exec = run(RegExp, 'exec'), time = read(Event, 'timeStamp'), path = run(Event, 'composedPath');
  const closest = run(Element, 'closest'), control = read(HTMLLabelElement, 'control'), active = read(Document, 'activeElement');
  const data = read(MessageEvent, 'data'), source = read(MessageEvent, 'source'), alone = run(Event, 'stopImmediatePropagation');
  const near = (el, what) => { try { return closest(el, what); } catch { return null; } };

  // When the keyboard comes to this page the app asks why, only the page can tell: the reader has just `pressed`
  // here, and in something that is typed in, or what they pressed went there at once (`typing`): a page that takes
  // the keyboard later does it by itself.
  const typed = 'input:not([type=button i], [type=checkbox i], [type=radio i], [type=range i], [type=file i], [type=submit i], [type=reset i], [type=image i]), textarea, select, [contenteditable]:not([contenteditable=false i]), [tabindex], canvas';
  let press = -1e4, click = press, on, used = false;
  addEventListener('pointerdown', e => {
    if (!e.isTrusted) return;
    used = true;
    press = time(e);
    on = path(e)[0];
    try { on = control(closest(on, 'label')) ?? on; } catch { /* in no label */ }
  }, true);
  addEventListener('click', e => { if (e.isTrusted) click = time(e); }, true);
  addEventListener('message', e => {
    if (!e.isTrusted || source(e) !== app) return;
    const asked = data(e);
    if (asked?.tessera !== 'keyboard') return;
    alone(e);
    // A press from before they last were in the app (`ago`) is over. A finger that rests on a field to paste takes half a second.
    const now = time(e), since = now - press, pressed = since < 1000 && since < asked.ago, went = since < 300 || now - click < 300;
    post({ tessera: 'keyboard', pressed, typing: pressed && !!(near(on, typed) || (went && near(active(page), typed))), word }, '*');
  });
  // A page in a tile or under a note only answers that.
  if (page.currentScript.hasAttribute('data-tile')) return;

  const key = read(KeyboardEvent, 'key'), code = read(KeyboardEvent, 'code'), modifier = run(KeyboardEvent, 'getModifierState');
  const taken = read(Event, 'defaultPrevented'), take = run(Event, 'preventDefault'), pointer = read(PointerEvent, 'pointerType');
  // Nor can the app see a wheel, a finger or a paging key, though what the page doesn't use of it scrolls the chat: say
  // that it is the reader's. The browser waits for the wheel's listener, so the word comes before the scroll.
  // `tap`: something was pressed or changed, and what that opens may take the room it needs. A mouse has
  // pressed when it goes down; a finger may still be about to scroll.
  const said = [0, 0];
  for (const kind of ['wheel', 'touchstart', 'touchmove', 'touchend', 'pointerdown', 'keydown', 'click', 'input']) {
    const does = /key|click|input/.test(kind), often = /move|input/.test(kind);
    addEventListener(kind, e => {
      if (!e.isTrusted) return;
      used = true;
      const tap = does || (kind === 'pointerdown' && pointer(e) === 'mouse'), at = time(e);
      // A drag moves and changes many times a second: once in 50 ms is enough, for each of the two.
      if (often && at - said[+tap] < 50) return;
      said[+tap] = at;
      post({ tessera: 'hand', tap, word }, '*');
    }, { capture: true, passive: kind !== 'wheel' });
  }
  // A keyboard event inside this frame cannot bubble to the view around it.
  addEventListener('keydown', e => {
    if (e.isTrusted && key(e) === 'Escape') post({ tessera: 'escape', word }, '*');
  }, true);
  // Nor can the app's own shortcuts (App.tsx): they go on working after a click in here, unless the page
  // took the key for itself. Every other key stays in the page.
  const withAlt = /^((Digit|Numpad)[1-9]|Slash|Space|Enter|Backquote|Key[WFUHJKL]|Arrow.+)$/, withCtrl = /^(k|n|b|,|tab)$/i;
  addEventListener('keydown', e => {
    if (!e.isTrusted || taken(e) || modifier(e, 'AltGraph')) return;
    const altKey = modifier(e, 'Alt'), ctrlKey = modifier(e, 'Control'), metaKey = modifier(e, 'Meta');
    if (!(altKey ? exec(withAlt, code(e)) : (ctrlKey || metaKey) && exec(withCtrl, key(e)))) return;
    take(e);
    post({ tessera: 'key', word, key: key(e), code: code(e), ctrlKey, metaKey, altKey, shiftKey: modifier(e, 'Shift') }, '*');
  });

  // What went wrong while the page drew, for the agent that wrote it and for who sees nothing of it: the browser's own
  // name for it and the line, never words of the page's. Nothing any more once the reader has done something here: a
  // page could spell out what they typed.
  const names = /^(?:Uncaught )?((?:Syntax|Type|Reference|Range|URI|Eval|Internal|Security|InvalidState|NotFound|NotSupported|HierarchyRequest|InvalidCharacter)?Error)\b/;
  const above = page.head.innerHTML.split('\n').length - 1, told = Object.create(null);
  const message = read(ErrorEvent, 'message'), line = read(ErrorEvent, 'lineno'), file = read(ErrorEvent, 'filename'), here = location.href.split('#')[0].split('?')[0];
  let count = 0, blocked = false;
  const wrong = (text) => {
    if (used || count > 2 || told[text]) return;
    told[text] = true;
    count++;
    post({ tessera: 'error', word, text }, '*');
  };
  // WebKit keeps both to itself in a page without an origin.
  const named = (text) => exec(names, text)?.[1] ?? 'Script error';
  addEventListener('error', e => {
    if (!e.isTrusted || used) return;
    const el = path(e)[0];
    if (el === window) {
      const at = file(e).startsWith(here) ? line(e) - above : 0;
      return wrong(named(message(e)) + (at > 0 ? ` on line ${at}` : ''));
    }
    const what = exec(/^(img|image|script|link|video|audio|source|track)$/, el.localName)?.[1] ?? 'part';
    // A refused load is reported twice, by the policy and by its element: once is enough.
    later(() => { if (!blocked) wrong(`One ${what} did not load`); });
  }, true);
  addEventListener('unhandledrejection', e => { if (e.isTrusted && !used) wrong(named(String(e.reason?.name)) + ' in a promise'); });
  addEventListener('securitypolicyviolation', e => {
    if (!e.isTrusted) return;
    blocked = true;
    wrong('Blocked, visuals have no network');
  });
})();
