// Included in the trusted head of an inline document, before the page draws.
// A layout hint only. The host treats even this small message as untrusted: the page can say the same, or change what is
// read here. What the host does believe is said by keys.js.
//
// The readability scan (walking up to 3,000 nodes with computed styles, text
// ranges and canvas reads) runs on load, 0.3 s after the first layout, 1.2 s
// after load, when the fonts are in and when the width changes. A size change
// alone (the resize observer) only re-reads the height. Any change to the
// page's nodes, text or attributes after that (an animation, a ticking counter)
// asks for a scan at most once a second, never at the pace it changes.
(() => {
  const post = parent.postMessage.bind(parent);
  const root = document.documentElement;
  let last = '', timer = 0, slow = 0, rescan = true, flags = null, scanWidth = 0, low = 0;
  // The window's width that the page is drawn for: when it was last measured, or drawn for another one since.
  let known = 0;
  // A 3D canvas reads back empty after its frame is shown: having one that works counts as drawn.
  const scenes = new WeakSet(), context = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
    const made = context.call(this, kind, ...rest);
    if (made && /webgl|webgpu/.test(kind)) scenes.add(this);
    return made;
  };
  const measure = () => {
    timer = 0;
    const body = document.body;
    if (!body) return;
    const rect = body.getBoundingClientRect();
    const margin = parseFloat(getComputedStyle(body).marginBottom) || 0;
    let height = Math.ceil(Math.max(rect.bottom + scrollY + margin, rect.top + scrollY + body.scrollHeight,
      root.scrollHeight > innerHeight + 1 ? root.scrollHeight : 0));
    const width = root.clientWidth;
    // No layout yet (also true while a transcript row is skipped offscreen).
    if (!width) return;
    // Out of sight a page is drawn for another width only once it is seen. Until then a chart stands there as wide as
    // it was, and would seem to need that much.
    if (known && innerWidth !== known) return;
    known = innerWidth;
    if (rescan || !flags || width !== scanWidth) {
      const first = !flags;
      flags = scan(width);
      scanWidth = width;
      rescan = false;
      // The first report can beat the host's listener. Let the next fit
      // report again even on a static page, without polling or another timer.
      if (first) setTimeout(() => { last = ''; scanSoon(); }, 300);
    }
    // Everything in it is placed over the page (position: fixed or absolute): it fills the frame it has.
    // Looked at anew first: a body just hidden has nothing in it any more.
    if (height < 12 && flags.content && (flags = scan(width)).content) height = root.scrollHeight;
    // Something placed at the window's foot is in nobody's height, and the window can be taller than the page.
    height = Math.max(height, Math.min(Math.ceil(low), innerHeight));
    // `full`: the width the layout needs. A wider page than its column is laid
    // out at that width (lib/visualFit.ts). `fill`: it can use any height.
    const data = { tessera:"size", height, width, full: Math.max(width, Math.ceil(root.scrollWidth)), ...flags };
    if (root.hasAttribute('data-fill')) data.fill = true;
    const key = JSON.stringify(data);
    if (last !== key) post(data, '*');
    last = key;
  };
  const clear = (colour) => /^transparent$|, 0\)$|\/ 0\)$/.test(colour);
  const painted = (s) => !clear(s.backgroundColor) || s.backgroundImage !== 'none' || s.boxShadow !== 'none' ||
    ['Top', 'Right', 'Bottom', 'Left'].some(side => parseFloat(s[`border${side}Width`]) && !clear(s[`border${side}Color`]));
  const scan = (width) => {
    const body = document.body;
    // Clipped means past the frame's own width: a page taller than its frame
    // scrolls inside it, and the scrollbar that takes (innerWidth - width) is
    // not the page's doing (a part sized to the window then spans under it).
    const edge = Math.max(width, innerWidth);
    let clipped = root.scrollWidth > edge + 2;
    let content = false, narrow = false;
    low = 0;
    // Skip hidden subtrees and count drawn content, not containers, scripts
    // or a canvas with no pixels. Bound work even for large generated pages.
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, n => {
      if (n.nodeType === Node.TEXT_NODE) return n.data.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      if (n.matches('script,style,noscript,template,title,defs')) return NodeFilter.FILTER_REJECT;
      const s = getComputedStyle(n);
      return s.display === 'none' || s.visibility === 'hidden' || +s.opacity === 0 ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    });
    const range = document.createRange();
    let node = body;
    for (let i = 0; node && i < 3000; i++, node = walker.nextNode()) {
      if (node.nodeType === Node.TEXT_NODE) {
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        if (!box.width || !box.height) continue;
        const s = getComputedStyle(node.parentElement);
        if (s.color === 'rgba(0, 0, 0, 0)' || s.color === s.backgroundColor) continue;
        if (box.left < -2 || box.right > edge + 2 || box.top + scrollY < -2) clipped = true;
        const size = parseFloat(s.fontSize);
        if (size < 11 || (box.width < size * 2 && box.height > size * 4)) narrow = true;
        content = true;
        continue;
      }
      const s = getComputedStyle(node);
      if (node.clientWidth && node.scrollWidth > node.clientWidth + 2 && s.overflowX !== 'visible') clipped = true;
      if (node.clientHeight && node.scrollHeight > node.clientHeight + 2 && /hidden|clip/.test(s.overflowY)) clipped = true;
      if (node !== body && /fixed|absolute/.test(s.position) && (!node.offsetParent || node.offsetParent === body)) {
        const { top, bottom } = node.getBoundingClientRect();
        if (top > 0) low = Math.max(low, bottom + scrollY);
      }
      if (content && !node.matches('canvas,img,svg,video,input,textarea,select')) continue;
      const box = node.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) continue;
      if (!node.matches('canvas,img,svg,video,input,textarea,select')) {
        // A drawing made of plain boxes, or of a component's own tree.
        content = node !== body && (!!node.shadowRoot?.childElementCount || painted(s) || ['::before', '::after'].some(p => {
          const q = getComputedStyle(node, p);
          return q.content !== 'none' && (q.content.length > 2 || painted(q));
        }));
        continue;
      }
      if (box.width < 8 || box.height < 8) continue;
      if (node.matches('img') && !node.naturalWidth) continue;
      if (node.matches('svg') && !node.querySelector('path,rect,line,circle,polyline,polygon,ellipse,text,use,image')) continue;
      if (node.matches('canvas') && !scenes.has(node)) {
        try {
          const probe = document.createElement('canvas');
          probe.width = probe.height = 32;
          const ctx = probe.getContext('2d');
          ctx.drawImage(node, 0, 0, 32, 32);
          if (!ctx.getImageData(0, 0, 32, 32).data.some(v => v)) continue;
        } catch { /* A picture from elsewhere on it can't be read back, but it is there. */ }
      }
      content = true;
    }
    return { content, clipped, narrow };
  };
  // A page can draw before the browser has given its frame a size, and nobody tells it once it has one:
  // a chart drawn to its window would stay a strip.
  if (!innerWidth || !innerHeight) {
    let told = false;
    addEventListener('resize', () => { told = true; }, { once: true });
    const sized = new ResizeObserver(() => {
      if (!innerWidth || !innerHeight) return;
      sized.disconnect();
      if (!told) dispatchEvent(new Event('resize'));
    });
    sized.observe(root);
  }
  const schedule = (full) => {
    if (full) rescan = true;
    if (!timer) timer = setTimeout(measure, 48);
  };
  const scanSoon = () => schedule(true);
  // (Its own observers run between the two frames.)
  const resized = () => requestAnimationFrame(() => requestAnimationFrame(() => { known = innerWidth; schedule(false); }));
  const scanLater = () => { if (!slow) slow = setTimeout(() => { slow = 0; scanSoon(); }, 1000); };
  addEventListener('load', () => {
    addEventListener('resize', resized);
    const watch = new ResizeObserver(() => schedule(false));
    watch.observe(root);
    watch.observe(document.body);
    new MutationObserver(scanLater)
      .observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    document.fonts.ready.then(scanSoon);
    scanSoon();
    setTimeout(scanSoon, 1200);
  });
  // It has the whole window now, so many of its own pixels tall (0: it is back in the chat). It stays the page it
  // was, with all that was chosen in it. A page can lay itself out for that, and the charts do (chart.js).
  addEventListener('message', e => {
    if (!e.isTrusted || e.source !== parent || e.data?.tessera !== 'full') return;
    e.stopImmediatePropagation();
    const room = Math.round(+e.data.height) || 0;
    root.toggleAttribute('data-full', room > 0);
    root.style.setProperty('--tessera-room', `${room}px`);
    dispatchEvent(new Event('tessera:full'));
    scanSoon();
  });
})();
