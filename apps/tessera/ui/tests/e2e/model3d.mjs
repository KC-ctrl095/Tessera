// The 3D model page (crates/model3d) framed as the chat frames a visual: the
// board's policy, a sandbox without an origin, its height taken from the page.
// Checked: it draws, a drag turns it, steps move parts, a cut shows solid
// faces and the inside, parts hide, a finger up or down scrolls the chat while
// sideways turns the model, the wheel only zooms after a click, nothing is
// drawn while nothing changes, both themes, phone and desktop, enlarged.
import path from "node:path";
import { SHOTS, check, device, finish, run, sleep } from "./cdp.mjs";
import { buildPages, open, serve } from "./model3d-host.mjs";

const OUT = path.join(SHOTS, "model3d");

/** A summary of the canvas's pixels: how many are drawn, and a fingerprint. */
const pixels = (f) => f.eval(`(() => {
  const c = document.querySelector('canvas'), o = document.createElement('canvas');
  o.width = 160; o.height = 120;
  const g = o.getContext('2d');
  g.drawImage(c, 0, 0, 160, 120);
  const d = g.getImageData(0, 0, 160, 120).data;
  let drawn = 0, solid = 0, hash = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] > 0) drawn++;
    if (d[i + 3] > 200) solid++;
    hash = (Math.imul(hash, 31) + d[i] + d[i + 1] * 7 + d[i + 2] * 13 + d[i + 3] * 17) | 0;
  }
  return { drawn: drawn / 19200, solid: solid / 19200, hash };
})()`);

/** Coverage of a few pixels around a point of the model, and how much their
 * brightness varies: a cut face is hatched, a surface is even. */
const at = (f, point) => f.eval(`(() => {
  const c = document.querySelector('canvas'), o = document.createElement('canvas');
  o.width = c.width; o.height = c.height;
  const g = o.getContext('2d');
  g.drawImage(c, 0, 0);
  const [x, y] = window.model3d.project(${point.join(",")});
  const k = c.width / c.clientWidth;
  const d = g.getImageData(Math.round(x * k) - 3, Math.round(y * k) - 3, 7, 7).data;
  let low = 255, high = 0, a = 0;
  for (let i = 0; i < d.length; i += 4) {
    const light = (d[i] + d[i + 1] + d[i + 2]) / 3;
    low = Math.min(low, light); high = Math.max(high, light); a += d[i + 3];
  }
  return { range: high - low, alpha: a / 49 };
})()`);

const view = (f) => f.eval("window.model3d.view()");
/** Whether all of the shown parts are inside the picture, with a little air. */
const reach = (f) => f.eval("window.model3d.reach()");
const inside = (r) => r.left > 0.02 && r.right < 0.98 && r.top > 0.02 && r.bottom < 0.98;
const lastSize = (p) => p.eval("window.sizes.at(-1)");

async function drag(p, x, y, dx, dy) {
  await p.down(x, y);
  for (let i = 1; i <= 6; i++) await p.move(x + (dx * i) / 6, y + (dy * i) / 6);
  await p.up(x + dx, y + dy);
  await sleep(250);
}

async function swipe(p, x, y, dx, dy) {
  const touch = (type, points) => p.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  await touch("touchStart", [{ x, y }]);
  for (let i = 1; i <= 10; i++) {
    await touch("touchMove", [{ x: x + (dx * i) / 10, y: y + (dy * i) / 10 }]);
    await sleep(16);
  }
  // Held still before lifting, so no fling is left to swallow the next touch.
  await sleep(250);
  await touch("touchMove", [{ x: x + dx, y: y + dy }]);
  await touch("touchEnd", []);
  await sleep(900);
}

run(async () => {
  const host = await serve(buildPages());
  const desk = await device();
  await desk.viewport(1440, 900);

  for (const theme of ["dark", "light"]) {
    console.log(`— desktop, ${theme}`);
    const f = await open(desk, host, `box-${theme}`);
    check(f.ready, "the page starts inside the chat's sandbox and policy");
    const first = await pixels(f);
    check(first.solid > 0.08, "the model is drawn", first);
    check(first.drawn < 0.9, "on a transparent ground", first);
    const size = await lastSize(desk);
    check(size?.content && !size.clipped && !size.narrow && size.height >= 300 && size.height <= 421, "it reports a readable page, at most 420 px tall", size);
    check(await f.eval(`document.documentElement.hasAttribute('data-fill') && !document.documentElement.hasAttribute('data-full')`), "it says it can use any height");
    check(await f.eval(`document.querySelector('canvas').getAttribute('aria-label').startsWith('3D model, 5 parts')`), "the canvas is named for screen readers");
    check(await f.eval(`document.querySelector('.m-size').textContent === '80 × 50 × 31 mm'`), "the size is written in mm");
    check((await f.eval(`[...document.querySelectorAll('.m-legend button')].map(b => b.textContent)`)).join("|") === "box|lid|screw ×3", "the legend names the parts, copies together");
    const frames = await f.eval("window.m3dFrames");
    await sleep(900);
    check((await f.eval("window.m3dFrames")) === frames, "nothing is drawn while nothing changes", frames);
    await desk.shot(path.join(OUT, `box-desktop-${theme}.png`));

    const canvas = await f.box("canvas");
    const before = await view(f);
    await drag(desk, canvas.cx, canvas.cy, 120, 40);
    const turned = await view(f);
    check(turned.az < before.az - 0.5 && turned.el > before.el + 0.2, "a drag turns the model", { before: before.az, after: turned.az });
    check((await pixels(f)).hash !== first.hash, "and the picture follows");
    check(await f.eval(`!document.querySelector('.m-reset').hidden`), "a way back appears once the view moved");
    await desk.mouse((await f.box(".m-reset")).cx, (await f.box(".m-reset")).cy);
    await sleep(250);
    check((await view(f)).az === before.az && (await f.eval(`document.querySelector('.m-reset').hidden`)), "Reset returns to the first view");

    // Steps move the parts they name, each on top of the one before.
    const start = await view(f);
    const next = await f.box(".m-next");
    await desk.mouse(next.cx, next.cy);
    await sleep(1300);
    let now = await view(f);
    check(now.step === 1 && Math.abs(now.at[2][2] - start.at[2][2] - 24) < 0.01 && now.at[0][2] === start.at[0][2], "step 1 lifts the screws and leaves the box", now.at);
    await desk.mouse(next.cx, next.cy);
    await sleep(1300);
    now = await view(f);
    check(Math.abs(now.at[1][2] - start.at[1][2] - 20) < 0.01 && Math.abs(now.at[2][2] - start.at[2][2] - 44) < 0.01, "step 2 lifts the lid, and the screws further", now.at);
    check(await f.eval(`document.querySelector('.m-texts p[aria-current]').textContent === 'Lift the lid straight up' && document.querySelector('.m-count').textContent === '2/3'`), "the step's sentence and number are shown");
    check((await pixels(f)).hash !== first.hash, "the picture shows the parts apart");
    await desk.shot(path.join(OUT, `box-step2-desktop-${theme}.png`));
    check((await lastSize(desk)).height === size.height, "stepping never changes the page's height");
    // Play from the end starts over and runs through.
    await desk.mouse(next.cx, next.cy);
    await sleep(1200);
    const play = await f.box(".m-play");
    await desk.mouse(play.cx, play.cy);
    check(await f.until(`window.model3d.view().step === 3 && !document.querySelector('.m-play').classList.contains('m-on')`, 15000), "Play runs through the steps and stops");

    // A part hides and comes back from the legend.
    const lid = await f.box(".m-legend button:nth-child(2)");
    await desk.mouse(lid.cx, lid.cy);
    await sleep(200);
    check((await view(f)).hidden[1] && (await f.eval(`document.querySelector('.m-legend button:nth-child(2)').getAttribute('aria-pressed') === 'false'`)), "tapping a part's name hides it");
    await desk.mouse(lid.cx, lid.cy);
    await sleep(200);
    check(!(await view(f)).hidden[1], "and shows it again");

    // The wheel belongs to the chat until the model is clicked.
    const c2 = await f.box("canvas");
    await desk.eval("scrollTo(0, 0)");
    await desk.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: c2.cx, y: c2.cy });
    const zoom = (await view(f)).zoom;
    await desk.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: c2.cx, y: c2.cy, deltaX: 0, deltaY: 120 });
    await sleep(500);
    check((await view(f)).zoom === zoom && (await desk.eval("scrollY")) > 40, "a wheel over the model scrolls the chat", await desk.eval("scrollY"));
    await desk.eval("scrollTo(0, 0)");
    await sleep(200);
    await desk.mouse(c2.cx, c2.cy);
    await desk.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: c2.cx, y: c2.cy, deltaX: 0, deltaY: -120 });
    await sleep(500);
    check((await view(f)).zoom < zoom && (await desk.eval("scrollY")) === 0, "after a click the wheel zooms", (await view(f)).zoom);
    check(await f.eval(`document.activeElement === document.querySelector('canvas') && !document.activeElement.matches(':focus-visible')`), "a click leaves no ring around it");
    await desk.key("ArrowLeft", "ArrowLeft", 0, 37);
    check((await view(f)).az !== before.az, "the arrow keys turn it");
    await desk.key("0", "Digit0", 0, 48);
    check((await view(f)).zoom === 1 && (await view(f)).az === before.az, "0 resets the view");
    check(!f.errors.length, "no script errors", f.errors);
    await f.detach();

    console.log(`— cut, ${theme}`);
    const c = await open(desk, host, `cut-${theme}`);
    check((await view(c)).cut.on, "a cut the agent asked for is on from the start");
    // At y = 10: the left wall and the floor are cut through, the middle is air.
    const wall = await at(c, [1.25, 10, 14]);
    const floor = await at(c, [40, 10, 1.25]);
    const inside = await at(c, [30, 47.5, 14]);
    check(wall.alpha > 250 && floor.alpha > 250, "the cut faces are filled, not a hollow shell", { wall, floor });
    check(wall.range > 20 && floor.range > 20 && inside.range < 8, "and hatched, apart from the surfaces seen inside", { wall, floor, inside });
    check(inside.alpha > 250, "the inside of the box is seen", inside);
    await desk.shot(path.join(OUT, `cut-desktop-${theme}.png`));
    const shown = await pixels(c);
    // Controls that grow after the first draw (touch sizes) move the picture clear of them.
    const framed = await c.eval("window.model3d.project(40, 25, 14)");
    await c.eval("document.querySelector('.m-cutbar').style.height = '90px'");
    await sleep(400);
    check((await c.eval("window.model3d.project(40, 25, 14)"))[1] < framed[1] - 10, "a taller cut bar moves the model up", framed);
    await c.eval("document.querySelector('.m-cutbar').style.height = ''");
    await sleep(400);
    const flip = await c.box(".m-flip");
    await desk.mouse(flip.cx, flip.cy);
    await sleep(250);
    check(!(await view(c)).cut.above && (await pixels(c)).hash !== shown.hash, "Flip keeps the other side");
    await desk.mouse(flip.cx, flip.cy);
    const slider = await c.box(".m-cutbar input");
    await desk.mouse(slider.x + slider.w * 0.8, slider.cy);
    await sleep(250);
    const moved = (await view(c)).cut.at;
    check(moved > 25 && (await c.eval(`document.querySelector('.m-cutbar output').value`)) === `${moved.toFixed(1)} mm`, "the slider moves the cut and says where", moved);
    const x = await c.box(".m-axes button:nth-child(1)");
    await desk.mouse(x.cx, x.cy);
    await sleep(300);
    check((await view(c)).cut.axis === 0, "the cut can run across another axis");
    const off = await c.box(".m-cut");
    await desk.mouse(off.cx, off.cy);
    await sleep(300);
    check(!(await view(c)).cut.on && (await c.eval(`document.querySelector('.m-cutbar').hidden`)), "Cut turns off again");
    check(!c.errors.length, "no script errors", c.errors);
    await c.detach();
  }

  console.log("— enlarged, and dense and many-part models");
  const full = await open(desk, host, "box-dark", { full: true });
  const big = await full.box("canvas");
  check(big.h > 600 && big.w > 1300, "enlarged, it takes the whole window", big);
  check((await full.eval(`getComputedStyle(document.querySelector('canvas')).touchAction`)) === "none", "enlarged, every gesture is the model's");
  await desk.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: big.cx, y: big.cy, deltaX: 0, deltaY: -120 });
  await sleep(300);
  check((await view(full)).zoom < 1, "and the wheel zooms at once");
  const again = await full.box(".m-reset");
  await desk.mouse(again.cx, again.cy);
  await sleep(300);
  check(inside(await reach(full)), "and Reset frames the whole model again", await reach(full));
  await desk.shot(path.join(OUT, "box-full-desktop-dark.png"));
  await full.detach();

  // The enlarged copy opens as the card was left (step, angle, zoom, hidden parts, cut).
  const card = await open(desk, host, "box-dark");
  await card.eval(`document.querySelector('.m-next').click()`);
  await sleep(1200);
  await card.eval(`(() => { const c = document.querySelector('canvas'); for (const key of ['ArrowLeft', 'ArrowLeft', 'ArrowUp', '+', '+', '+', '+', '+', '+']) c.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); document.querySelector('.m-legend button').click(); document.querySelector('.m-cut').click(); })()`);
  await sleep(500);
  const left = await view(card);
  const told = await desk.eval("window.view");
  await card.detach();
  const same = (a, b) => a.step === b.step && ['az', 'el', 'zoom'].every((k) => Math.abs(a[k] - b[k]) < 0.002) && `${a.hidden} ${a.cut.on}` === `${b.hidden} ${b.cut.on}`;
  const larger = await open(desk, host, "box-dark", { full: true, view: told });
  check(same(await view(larger), left), "the enlarged copy opens as the card was left", { told });
  await larger.detach();
  const odd = await open(desk, host, "box-dark", { full: true, view: "1,<b>,2" });
  check((await view(odd)).step === 0 && !(await view(odd)).cut.on && !odd.errors.length, "a view that doesn't read is left alone", await view(odd));
  await odd.detach();

  // Zoomed a little, all of it still in the card: the enlarged view, of another shape, shows all of it too.
  // Density 1: a second density here leaks into the desktop's frames later (headless Chrome).
  const upright = await device();
  await upright.viewport(412, 915, true, 1);
  const small_ = await open(upright, host, "box-dark");
  await small_.eval(`document.querySelector('canvas').dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }))`);
  await sleep(500);
  const little = await upright.eval("window.view");
  await small_.detach();
  const tall = await open(upright, host, "box-dark", { full: true, view: little });
  check(!!little && inside(await reach(tall)), "zoomed a little, the enlarged view still shows the whole model", { little, at: await reach(tall) });
  await tall.detach();
  await upright.close();

  console.log("— framed whole, in every shape and at every step");
  for (const [w, h, touch, whole] of [[1440, 900, false, false], [1440, 900, false, true], [1100, 420, false, true], [412, 915, true, false], [412, 915, true, true], [344, 882, true, false]]) {
    const shape = `${w}×${h}${whole ? " enlarged" : ""}`;
    const window_ = await device();
    await window_.viewport(w, h, touch, 1);
    const f = await open(window_, host, "box-dark", { full: whole, above: 8 });
    const at = [await reach(f)];
    for (let i = 0; i < 3; i++) {
      await f.eval("document.querySelector('.m-next').click()");
      await sleep(1200);
      at.push(await reach(f));
    }
    check(at.every(inside), `${shape}: the model is whole at the start and after every step`, at.map((r) => [r.left, r.right, r.top, r.bottom].map((v) => +v.toFixed(2))));
    await f.detach();
    await window_.close();
  }
  await desk.viewport(1440, 900);

  const many = await open(desk, host, "many-dark", { title: "Spacers" });
  const height = (await lastSize(desk)).height;
  const list = await many.box(".m-parts");
  check(!!list && (await many.eval(`document.querySelector('.m-legend').hidden`)), "a long list of parts waits behind one button");
  await desk.mouse(list.cx, list.cy);
  await sleep(700);
  const grown = (await lastSize(desk)).height;
  check(!(await many.eval(`document.querySelector('.m-legend').hidden`)) && grown === height, "it opens over the model without growing the page", { height, grown });
  const beside = await many.eval(`document.querySelector('.m-many').getBoundingClientRect().left / document.querySelector('.m-stage').clientWidth`);
  const moved = await reach(many);
  check(moved.right < beside && moved.left > 0.02, "and the model moves over, clear of the list", { beside, moved });
  await desk.shot(path.join(OUT, "many-desktop-dark.png"));
  const size = await lastSize(desk);
  check(size.content && !size.clipped, "nothing in it is reported as cut off", size);
  const whole = await many.eval(`[...document.querySelectorAll('.m-many button')].map(b => ({ text: b.textContent, cut: [b, ...b.querySelectorAll('*')].some(e => e.scrollWidth > e.clientWidth + 1) }))`);
  check(whole.length === 12 && whole.every((n, i) => n.text === `spacer with a rather long name number ${i + 1}` && !n.cut), "with room for them, every name is whole", whole.slice(0, 2));
  await many.detach();

  const tight = await open(desk, host, "many-dark", { title: "Spacers", col: 280 });
  const show = await tight.box(".m-parts");
  await desk.mouse(show.cx, show.cy);
  await sleep(700);
  const ends = await tight.eval(`[...document.querySelectorAll('.m-many button')].map(b => { const [head, tail] = b.querySelectorAll('.m-name span'); if (!tail) return null; const r = b.getBoundingClientRect(), t = tail.getBoundingClientRect(); return { cut: head.scrollWidth > head.clientWidth, seen: t.width > 0 && t.right <= r.right + 0.5, tail: tail.textContent }; })`);
  check(ends.length === 12 && ends.every((n, i) => n?.cut && n.seen && n.tail.endsWith(` ${i + 1}`)) && (await tight.eval(`(() => { const l = document.querySelector('.m-many'); return l.scrollWidth <= l.clientWidth; })()`)), "only a name too long for the list loses its middle, and its number stays", ends.slice(0, 2));
  await tight.detach();

  const t0 = Date.now();
  const knot = await open(desk, host, "knot-dark", { title: "Knot" });
  console.log(`  (300,000 triangles ready after ${Date.now() - t0} ms in software rendering)`);
  check(knot.ready && (await pixels(knot)).solid > 0.1, "a model of 300,000 triangles draws");
  await desk.shot(path.join(OUT, "knot-desktop-dark.png"));
  await knot.detach();

  // The floor's lines are as far apart as the whole model is large, however thin it is.
  const mast = await open(desk, host, "mast-dark", { title: "Mast" });
  const ground = await pixels(mast);
  check(mast.ready && ground.drawn - ground.solid < 0.25, "a tall, thin model stands on lines, not on a grey field", ground);
  await desk.shot(path.join(OUT, "mast-desktop-dark.png"));
  await mast.detach();

  for (const theme of ["dark", "light"]) {
    console.log(`— phone, ${theme}`);
    // A device each: headless Chrome stops sending touches into a frame's own
    // process after the page around it has been loaded a second time.
    const phone = await device();
    await phone.viewport(412, 915, true, 2);
    const f = await open(phone, host, `box-${theme}`, { above: 500 });
    await phone.eval("scrollTo(0, 260)");
    await sleep(500);
    check(f.ready && (await pixels(f)).solid > 0.08, "drawn on a phone");
    check((await phone.eval("visualViewport.scale")) === 1, "the chat is not zoomed", await phone.eval("visualViewport.scale"));
    const size = await lastSize(phone);
    check(!size.clipped && !size.narrow && size.height <= 421, "fits the column, at most 420 px tall", size);
    const small = await f.eval(`[...document.querySelectorAll('button:not([hidden])')].filter(b => b.offsetParent).map(b => b.getBoundingClientRect()).filter(r => r.width < 43.5 || r.height < 43.5).length`);
    check(small === 0, "every button is at least 44 px", small);
    const canvas = await f.box("canvas");
    const before = await view(f);
    const y0 = await phone.eval("scrollY");
    await swipe(phone, canvas.cx, canvas.cy + 60, 4, -160);
    const y1 = await phone.eval("scrollY");
    const after = await view(f);
    check(y1 > y0 + 80, "a finger up the model scrolls the chat", { y0, y1 });
    check(after.az === before.az && after.el === before.el, "and doesn't turn it", after);
    const c2 = await f.box("canvas");
    await swipe(phone, c2.cx - 70, c2.cy, 140, 8);
    const turned = await view(f);
    check(turned.az < before.az - 0.5 && (await phone.eval("scrollY")) === y1, "a finger sideways turns it, the chat stays", { az: turned.az, y: await phone.eval("scrollY") });
    // Two fingers apart: closer.
    const c3 = await f.box("canvas");
    const two = (type, d) => phone.send("Input.dispatchTouchEvent", { type, touchPoints: d === null ? [] : [{ x: c3.cx - d, y: c3.cy, id: 1 }, { x: c3.cx + d, y: c3.cy, id: 2 }] });
    await two("touchStart", 30);
    for (let d = 40; d <= 110; d += 10) await two("touchMove", d);
    await two("touchEnd", null);
    await sleep(400);
    check((await view(f)).zoom < 0.7, "two fingers zoom", (await view(f)).zoom);
    for (let i = 0; i < 2; i++) await phone.tap(c3.cx, c3.cy);
    await sleep(300);
    check((await view(f)).zoom === 1, "a double tap resets the view");
    // A step pressed while the picture itself is above the window: the model is there when it comes back.
    const apart = await f.eval("(() => { const b = (s) => document.querySelector(s).getBoundingClientRect(); return b('.m-next').top - b('.m-stage').bottom; })()");
    const stage = await f.box(".m-stage"), back = await phone.eval("scrollY");
    await phone.eval(`scrollBy(0, ${stage.y + stage.h + 4})`);
    await sleep(500);
    const next = await f.box(".m-next");
    await phone.tap(next.cx, next.cy);
    await sleep(500);
    await phone.eval(`scrollTo(0, ${back})`);
    await sleep(500);
    const there = await view(f);
    check(apart >= 4 && next.y >= 0 && there.step === 1 && inside(await reach(f)) && (await pixels(f)).solid > 0.08, "a step pressed while the picture is out of view leaves the model whole", { apart, step: there.step, at: await reach(f), drawn: await pixels(f) });
    await f.eval("document.querySelector('.m-back').click()");
    await sleep(1200);
    await phone.shot(path.join(OUT, `box-phone-${theme}.png`));
    check(!f.errors.length, "no script errors", f.errors);
    await f.detach();
    await phone.close();
  }

  console.log("— a long list of parts on a phone");
  const small = await device();
  await small.viewport(412, 915, true, 2);
  const parts = await open(small, host, "many-dark", { title: "Spacers" });
  const closed = (await lastSize(small)).height;
  const open_ = await parts.box(".m-parts");
  await small.tap(open_.cx, open_.cy);
  await sleep(700);
  const under = await parts.eval(`(() => { const l = document.querySelector('.m-many'), s = document.querySelector('.m-stage'); return { list: l.getBoundingClientRect().top, picture: s.getBoundingClientRect().bottom, height: s.clientHeight, scrolls: l.scrollHeight > l.clientHeight }; })()`);
  check(under.list >= under.picture - 1 && under.scrolls, "the list opens under the picture and scrolls by itself", under);
  const fit = await reach(parts);
  check(under.height > 100 && inside(fit) && fit.top * under.height >= 40, "the whole model stays in the smaller picture, below the buttons", { under, fit });
  check((await lastSize(small)).height === closed, "the page keeps its height", { closed, now: (await lastSize(small)).height });
  await small.shot(path.join(OUT, "many-phone-dark.png"));
  await small.tap(open_.cx, open_.cy);
  await sleep(500);
  check(await parts.eval(`document.querySelector('.m-legend').hidden && !document.getElementById('m3d').style.height`), "and closes again");
  await parts.detach();
  // The picture is three quarters as high as it is wide: seldom a whole number of pixels.
  await small.viewport(413, 915, true, 2);
  const uneven = await open(small, host, "many-dark", { title: "Spacers" });
  const shut = (await lastSize(small)).height;
  const opener = await uneven.box(".m-parts");
  await small.tap(opener.cx, opener.cy);
  await sleep(700);
  const kept = await uneven.eval("[document.querySelector('.m-legend').hidden, document.getElementById('m3d').getBoundingClientRect().height]");
  check(!kept[0] && kept[1] % 1 && (await lastSize(small)).height === shut, "…also when that is no whole number of pixels", { shut, now: (await lastSize(small)).height, kept });
  await uneven.detach();
  // Enlarged there is room for more of the list at once.
  const roomy = await open(small, host, "many-dark", { full: true });
  const opens = await roomy.box(".m-parts");
  await small.tap(opens.cx, opens.cy);
  await sleep(700);
  const share = await roomy.eval(`(() => { const l = document.querySelector('.m-many'); return { list: l.clientHeight / innerHeight, scrolls: l.scrollHeight > l.clientHeight }; })()`);
  check(share.list > 0.4 && share.list < 0.5 && inside(await reach(roomy)), "enlarged, the open list takes nearly half of the window and the model the rest", { share, at: await reach(roomy) });
  await small.shot(path.join(OUT, "many-full-phone-dark.png"));
  await roomy.detach();
  await small.close();

  const outside = host.requests.filter((r) => !/^\/(host|page\/|board-lib\/|favicon)/.test(r));
  check(!outside.length, "the page asked for nothing but the bundled library", outside);
  host.close();
  await desk.close();
  finish();
});
