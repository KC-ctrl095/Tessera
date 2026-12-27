// What I sent at once is one block on my side: pictures, video, sound and files on top, each as wide as the block, my
// words below, one right edge for all my messages. One picture alone has its own shape; more are a tidy grid. Synthetic
// content only.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";
import { clip, sound } from "../../dev/draw-fixture.mjs";

const PANE = ".pane.focused .transcript";
const draw = (w, h, label, mime = "image/jpeg") => `(() => { const c = document.createElement('canvas'); c.width = ${w}; c.height = ${h}; const g = c.getContext('2d'); g.fillStyle = '#9cc4dd'; g.fillRect(0, 0, ${w}, ${h}); g.fillStyle = '#55703d'; g.fillRect(0, ${h} * .45, ${w}, ${h}); g.fillStyle = '#fff'; g.font = 'bold ' + Math.min(${w}, ${h}) / 6 + 'px sans-serif'; g.fillText('${label}', ${w} * .08, ${h} * .3); return c.toDataURL('${mime}', .8).split(',')[1]; })()`;
const LONG = "This is the lower bed this morning, about an hour after the sprinkler ran. The left half looks dry again and the right half stays wet, although both get the same water. The pipe on the left was new in March. Could it be the slope, or is the nozzle blocked?";

run(async () => {
  await mock("/__mock/reset");
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, "Own message");
  const picture = async (name, w, h, mime = "image/jpeg") => ({ name, mime, picture: true, data: await p.eval(draw(w, h, name.split(".")[0], mime)) });
  const tall = await picture("upright.jpg", 1200, 1600), wide = await picture("panorama.jpg", 2000, 520), land = await picture("beds.png", 900, 600, "image/png"), icon = await picture("sign.png", 64, 64, "image/png"), strip = await picture("long.webp", 500, 4000, "image/webp");
  const video = { name: "time-lapse.webm", mime: "video/webm", data: clip(), width: 640, height: 360, duration_ms: 3000 }, memo = { name: "voice-memo.ogg", mime: "audio/ogg", data: sound(), duration_ms: 4000 }, csv = { name: "seeds.csv", mime: "text/csv", text: "name,grams\nbasil,2\nchard,5" };
  const TURNS = [
    ["one upright photo", "Why?", [tall]],
    ["one photo, no words", "", [land]],
    ["one photo, much to read", LONG, [tall]],
    ["three photos", "What is different between these?", [tall, wide, land]],
    ["five photos", "Five of them.", [tall, wide, land, strip, tall]],
    ["photos, a video, a sound and a table", "Please read these.", [tall, wide, video, memo, csv]],
    ["a table", "What is in it?", [csv]],
    ["a small sign", "What does this mean?", [icon]],
  ];
  const s = await mock("/__mock/draw-chat", { title: "Garden", turns: TURNS.map(([, q, sent]) => ({ q, sent, answer: "I looked at it. The upper bed is further along." })) });
  for (const [tag, w, h, touch, dpr] of [["desktop", 1440, 900, false, 1], ["tablet", 1316, 822, true, 2], ["phone", 412, 915, true, 2.625], ["cover", 344, 882, true, 2.8]]) {
    await p.viewport(w, h, touch, dpr);
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${s.session.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`document.querySelectorAll('${PANE} .msg-user').length === ${TURNS.length} && document.querySelectorAll('${PANE} .bubble-img').length === 14`, 20000);
    await sleep(600);
    const all = await p.eval(`(async () => {
      const t = document.querySelector('${PANE}'), out = [];
      t.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      for (const m of t.querySelectorAll('.msg-user')) {
        const b = m.querySelector('.bubble'), before = m.offsetHeight;
        m.scrollIntoView({ block: 'center' });
        const seen = [...m.querySelectorAll('.bubble-img')].filter((e) => e.getClientRects().length), there = () => seen.every((e) => e.querySelector('img')?.naturalWidth);
        for (let n = 0; n < 100 && !there(); n++) await new Promise((r) => setTimeout(r, 30));
        await Promise.all([...m.querySelectorAll('.bubble-img img')].filter((i) => i.getClientRects().length).map((i) => i.decode().catch(() => {})));
        await new Promise((r) => setTimeout(r, 150));
        const r = (e) => { const x = e.getBoundingClientRect(); return { l: x.left, r: x.right, t: x.top, b: x.bottom, w: x.width, h: x.height }; };
        const col = r(m), words = b.querySelector('.bubble-text');
        out.push({ col, box: r(b), drawn: there(), grew: m.offsetHeight - before, loose: [...m.children].filter((e) => !e.matches('.bubble, .msg-foot')).length,
          pictures: [...b.querySelectorAll('.bubble-img')].filter((e) => e.getClientRects().length).map((e) => ({ ...r(e), more: getComputedStyle(e, '::after').content, fit: getComputedStyle(e.firstElementChild).objectFit })),
          rows: [...b.querySelectorAll('.msg-files > *')].map((e) => ({ ...r(e), name: e.querySelector('.shared-file-name, .media-name')?.textContent, cut: [...e.querySelectorAll('.shared-file-name, .media-name')].some((n) => n.scrollWidth > n.clientWidth), frame: e.querySelector('.media-frame') && r(e.querySelector('.media-frame')), play: !!e.querySelector('.vp-big'), save: r(e.querySelector('.media-save')).r })),
          words: words && r(words), overflow: b.scrollWidth - b.clientWidth });
      }
      return out;
    })()`);
    const same = (a, b, tol = 1) => Math.abs(a - b) <= tol, by = Object.fromEntries(TURNS.map(([name], i) => [name, all[i]]));
    for (const [name, , sent] of TURNS) {
      const m = by[name], n = sent.filter((x) => x.picture).length, parts = [...m.pictures, ...m.rows];
      check(!m.loose && same(m.box.r, m.col.r) && m.box.w <= m.col.w * 0.95 && m.box.w <= 440 && m.overflow <= 0, `${tag}, ${name}: one block on my side, never across the column`, { box: m.box, col: m.col, loose: m.loose });
      check(parts.every((x) => x.l >= m.box.l - 1 && x.r <= m.box.r + 1) && (!m.words || parts.every((x) => x.b <= m.words.t + 1)), `${tag}, ${name}: …what went with it on top, my words below`, { words: m.words, parts });
      check(m.drawn && Math.abs(m.grew) <= 1, `${tag}, ${name}: …as tall as it will be before its pictures are drawn`, [m.drawn, m.grew]);
      if (n > 1) {
        const rows = Object.values(Object.groupBy(m.pictures, (x) => Math.round(x.t)));
        check(rows.every((r) => same(r[0].l, m.box.l) && same(r.at(-1).r, m.box.r) && r.every((x, i) => same(x.h, r[0].h) && (!i || same(x.l - r[i - 1].r, 2, 0.6)))), `${tag}, ${name}: …the pictures fill it from edge to edge, with equal gaps`, m.pictures);
      }
      if (m.rows.length) check(m.rows.every((x) => same(x.l, m.box.l) && same(x.r, m.box.r) && same(x.save, m.rows[0].save, 45) && !x.cut), `${tag}, ${name}: …video, sound and files are rows of its width`, m.rows);
    }
    const one = by["one upright photo"], bare = by["one photo, no words"], much = by["one photo, much to read"], sign = by["a small sign"], five = by["five photos"], mixed = by["photos, a video, a sound and a table"];
    check(same(one.pictures[0].w, one.box.w) && same(one.pictures[0].w / one.pictures[0].h, 0.75, 0.02), `${tag}: a photo alone fills its block in its own shape`, one);
    check(same(bare.pictures[0].w, bare.box.w) && same(bare.pictures[0].h, bare.box.h) && same(bare.pictures[0].w / bare.pictures[0].h, 1.5, 0.02), `${tag}: …without words it is the block`, bare);
    check(much.box.w >= Math.min(one.box.w + 20, much.col.w * 0.88 - 1) && same(much.pictures[0].w, much.box.w) && much.pictures[0].h <= Math.min(384, h * 0.52) + 1, `${tag}: …with much to read under it the block is wide enough for that`, { much: much.box, one: one.box });
    check(sign.pictures[0].fit === "scale-down" && sign.pictures[0].h <= 100, `${tag}: a small sign isn't blown up`, sign.pictures[0]);
    check(five.pictures.length === 4 && five.pictures[3].more === '"+2"' && five.pictures.slice(0, 3).every((x) => x.more === "none"), `${tag}: five photos are four, and how many more there are`, five.pictures.map((x) => x.more));
    const film = mixed.rows[0];
    check(film.play && same(film.frame.w, mixed.box.w) && same(film.frame.w / film.frame.h, 16 / 9, 0.03), `${tag}: the video is as large as the pictures, with its play sign`, film);
    check(mixed.rows.map((x) => x.name).join() === "time-lapse.webm,voice-memo.ogg,seeds.csv", `${tag}: each has its name`, mixed.rows.map((x) => x.name));
    // The fifth photo is behind the fourth: the viewer has them all.
    await p.eval(`(() => { const e = document.querySelectorAll('${PANE} .msg-user')[4].querySelectorAll('.bubble-img')[3]; e.scrollIntoView({ block: 'center' }); e.click(); })()`);
    await p.waitFor(`document.querySelector('.lightbox-view .lb-img.ready')`, 8000);
    check((await p.eval(`document.querySelector('.lightbox-view .lb-count').textContent`)) === "10 / 14", `${tag}: the viewer goes through all of the chat's, the fifth too`, await p.eval(`document.querySelector('.lightbox-view .lb-count').textContent`));
    await p.eval(`__mod('lib/viewer.ts').then(m => m.closeViewer())`);
    for (const [i, name] of [[0, "one"], [3, "three"], [5, "mixed"]]) {
      await p.eval(`document.querySelectorAll('${PANE} .msg-user')[${i}].scrollIntoView({ block: 'center' })`);
      await sleep(300);
      await p.shot(`${SHOTS}/own-message-${name}-${tag}.png`);
    }
  }
  check(!p.errors.length, "no page errors", p.errors.slice(0, 5));
  finish();
});
