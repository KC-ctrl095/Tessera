// Tessera's chart helper for visuals: small SVG charts in the app's colours.
// Loaded only inside a visual's own frame (`<script src="/board-lib/chart.js">`);
// no network, no dependencies. Part of Tessera, under the project's licence.
//
//   chart(target, { type, labels, series, unit, format, stacked, height, max })
//   type     "bar" (default), "hbar" (horizontal, for rankings and long labels),
//            "line", "area" or "donut"
//   labels   the categories or times along the axis (donut: the slices)
//   series   [{ name, values: [...] }, ...] (donut: one series), or just a values array
//   unit     put after numbers ("%", " ms"); a leading "$" or "€" goes before them
//   format   (n) => string, for anything else
//
// It redraws when its box changes width and shows the values on hover or tap. It looks like the app's own charts
// (components/chat/AnswerVisual.tsx): both can stand in one answer. On the whole window it takes the height that is left.
(function () {
  "use strict";
  var NS = "http://www.w3.org/2000/svg";
  var COLOURS = ["var(--tessera-c1)", "var(--tessera-c2)", "var(--tessera-c3)", "var(--tessera-c4)", "var(--tessera-c5)", "var(--tessera-c6)"];
  var FALLBACK = ["#d4ad5e", "#7aa2e3", "#5fb39e", "#e0a84f", "#e8714c", "#9b948a"];

  function colour(i) {
    var probe = getComputedStyle(document.documentElement).getPropertyValue("--tessera-c1");
    return probe ? COLOURS[i % COLOURS.length] : FALLBACK[i % FALLBACK.length];
  }

  function el(name, attrs, style, parent) {
    var e = document.createElementNS(NS, name);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    for (var s in style || {}) e.style.setProperty(s, style[s]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function html(tag, cls, text, parent) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  }

  /** 1234 → "1.2k"; with the chart's unit (unless `bare`) or format. */
  function formatter(o, bare) {
    if (typeof o.format === "function") return o.format;
    var unit = o.unit || "";
    var pre = /^[$€£¥]/.test(unit) ? unit : "";
    // "30 l", "12 ms", as it is written; "30%" and "3x" stay together.
    var post = pre ? "" : /^[a-wyzµ]/i.test(unit) ? " " + unit : unit;
    return function (n) {
      if (n == null || isNaN(n)) return "–";
      var a = Math.abs(n), s;
      if (a >= 1e9) s = trim(n / 1e9) + "B";
      else if (a >= 1e6) s = trim(n / 1e6) + "M";
      else if (a >= 1e4) s = trim(n / 1e3) + "k";
      else s = Math.round(n * 100) / 100 + "";
      return bare ? s : pre + s + post;
    };
  }
  function trim(n) {
    return (Math.round(n * 10) / 10 + "").replace(/\.0$/, "");
  }

  /** How much larger than normal the text is that the reader chose: the letters follow it, and what they need is counted in it. */
  function larger() {
    return Math.max(1, (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--tessera-fs")) || 14) / 14);
  }

  /** The marks of an axis: steps of 1, 2 or 5 (times ten), at most `most` of them, the ends included. */
  function ticks(lo, hi, most, whole) {
    if (lo === hi) hi = lo + 1;
    var rough = (hi - lo) / most, ten = Math.pow(10, Math.floor(Math.log10(rough))), step = ten * 10, out = [];
    [5, 2, 1].forEach(function (m) { if (m * ten >= rough * 0.9999) step = m * ten; });
    if (whole) step = Math.max(1, step);
    for (var i = Math.floor(lo / step + 1e-9), end = Math.ceil(hi / step - 1e-9); i <= end; i++) out.push(Number((i * step).toPrecision(12)));
    return out;
  }

  var STYLE =
    ".tc{font:inherit;color:var(--tessera-fg,#ece6dc);position:relative}" +
    ".tc svg{display:block;overflow:visible}" +
    ".tc text{fill:var(--tessera-muted,#9b948a);font-size:calc(13px*var(--tc-larger));transition:fill .12s}" +
    ".tc text.tc-on,.tc .tc-value{fill:var(--tessera-fg,#ece6dc)}" +
    ".tc .tc-value{font-weight:500}" +
    ".tc .tc-legend{display:flex;flex-wrap:wrap;gap:4px 14px;margin:8px 0 0;font-size:calc(13px*var(--tc-larger));line-height:1.45;color:var(--tessera-muted,#9b948a)}" +
    ".tc .tc-key{display:inline-flex;align-items:baseline;gap:6px}" +
    ".tc i{flex:none;width:8px;height:8px;border-radius:2px;display:inline-block}" +
    ".tc .tc-parts{flex:1 1 200px;display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;column-gap:10px;font-size:calc(14px*var(--tc-larger));line-height:1.45}" +
    ".tc .tc-parts>div{display:grid;grid-template-columns:subgrid;grid-column:1/-1;align-items:baseline;padding:4.5px 0}" +
    ".tc .tc-parts>div+div{border-top:1px solid var(--tessera-border,#34312d)}" +
    ".tc .tc-parts span{overflow-wrap:anywhere}" +
    ".tc .tc-parts b{font-weight:550;text-align:end}" +
    ".tc .tc-parts small{font-size:1em;min-width:2.6em;text-align:end;color:var(--tessera-muted,#9b948a)}" +
    ".tc .tc-tip{position:absolute;pointer-events:none;display:grid;gap:1px;background:var(--tessera-surface,#1d1b19);color:var(--tessera-muted,#9b948a);" +
    "border:1px solid var(--tessera-border,#34312d);border-radius:4px;padding:5px 9px 6px;font-size:calc(12.5px*var(--tc-larger));line-height:1.45;white-space:nowrap;z-index:2}" +
    ".tc .tc-tip[hidden]{display:none}" +
    ".tc .tc-tip b{font-weight:600;color:var(--tessera-fg,#ece6dc)}" +
    ".tc .tc-tip div{display:flex;align-items:baseline;gap:6px}" +
    ".tc .tc-tip div b{margin-left:auto;padding-left:6px}";

  function addStyle() {
    if (document.getElementById("tessera-chart-style")) return;
    var s = document.createElement("style");
    s.id = "tessera-chart-style";
    s.textContent = STYLE;
    (document.head || document.documentElement).appendChild(s);
  }

  function normalise(o) {
    var series = o.series || [];
    if (series.length && typeof series[0] === "number") series = [{ name: o.name || "", values: series }];
    series = series.map(function (s, i) {
      return { name: s.name == null ? "" : String(s.name), values: (s.values || []).map(Number), colour: s.color || s.colour || colour(i) };
    });
    var labels = (o.labels || (series[0] ? series[0].values.map(function (_, i) { return i + 1; }) : [])).map(String);
    return { series: series, labels: labels };
  }

  function legend(root, series) {
    if (series.length < 2) return;
    var l = html("div", "tc-legend", null, root);
    series.forEach(function (s) {
      var k = html("span", "tc-key", null, l);
      html("i", null, null, k).style.background = s.colour;
      k.appendChild(document.createTextNode(s.name));
    });
  }

  /** The values of one column, beside it: `x0` and `x1` are its sides, `y` its top. */
  function tip(root) {
    var t = html("div", "tc-tip", null, root);
    t.hidden = true;
    return {
      show: function (x0, x1, y, height, title, rows) {
        t.textContent = "";
        html("b", null, title, t);
        rows.forEach(function (r) {
          var line = html("div", null, null, t);
          html("i", null, null, line).style.background = r[0];
          if (r[1]) line.appendChild(document.createTextNode(r[1]));
          html("b", null, r[2], line);
        });
        t.hidden = false;
        var w = root.clientWidth, own = t.offsetWidth;
        t.style.left = Math.max(0, Math.min(w - own, x1 + 8 + own <= w ? x1 + 8 : x0 - 8 - own)) + "px";
        t.style.top = Math.max(0, Math.min(height - t.offsetHeight, y)) + "px";
      },
      hide: function () {
        t.hidden = true;
      },
    };
  }

  // Fit each name to its own band (without a `margin`: into the column beside the bars, on one line).
  // Measure in the chart font without laying out the SVG again for every word we try.
  function categories(root, labels, band, margin, grow) {
    var ctx = document.createElement("canvas").getContext("2d"), style = getComputedStyle(root);
    if (ctx) ctx.font = style.fontWeight + " " + 13 * grow + "px " + style.fontFamily;
    function width(s) { return ctx ? ctx.measureText(s).width : 7 * grow * s.length; }
    var gap = 4, room = band - gap, cut = !margin || labels.length <= 6, step = 1;
    var names = labels.map(function (name) {
      var first = name, second = "", w = width(first), title;
      if (w > room && margin) {
        // The last space that fits leaves as little as possible on line two.
        for (var j = name.indexOf(" "); j > 0; j = name.indexOf(" ", j + 1)) {
          if (width(name.slice(0, j)) > room) break;
          first = name.slice(0, j);
          second = name.slice(j + 1);
        }
        w = Math.max(width(first), width(second));
      }
      if (cut && w > room) {
        var s = second || first, lo = 0, hi = s.length;
        while (lo + 1 < hi) {
          var mid = Math.floor((lo + hi) / 2);
          if (width(s.slice(0, mid) + "…") <= room) lo = mid;
          else hi = mid;
        }
        if (lo && /[\ud800-\udbff]/.test(s[lo - 1])) lo--;
        if (second) second = s.slice(0, lo) + "…";
        else first = s.slice(0, lo) + "…";
        title = name;
      }
      return { first: first, second: second, title: title, w: w };
    });
    // Dense axes can share spare space between names. Where they collide only every second is written, or every third…
    function collide() {
      var right = -margin.l;
      return names.some(function (name, i) {
        var x = band * (i + 0.5);
        if (i % step) return false;
        if (x - name.w / 2 < right || x + name.w / 2 > band * names.length + margin.r) return true;
        right = x + name.w / 2 + gap;
      });
    }
    while (!cut && step < names.length && collide()) step++;
    return names.map(function (name, i) { return i % step ? null : name; });
  }

  /** `more`: how much taller than by itself (on the whole window, see `spread`). */
  function draw(root, o, more) {
    root.textContent = "";
    root.className = "tc" + (o.className ? " " + o.className : "");
    var grow = larger(), row = 14 * grow;
    root.style.setProperty("--tc-larger", grow);
    var d = normalise(o), fmt = formatter(o), type = o.type || "bar";
    var width = Math.max(200, root.clientWidth || 600);
    function tall(own, least, most) { return more ? Math.max(Math.min(own, least), Math.min(own + more, most)) : own; }
    if (type === "donut" || type === "pie") return donut(root, d, o, fmt, width, tall(o.height || 220, 140, 440));
    var horizontal = type === "hbar", upright = !horizontal;
    var n = d.labels.length;
    var under = (horizontal ? 8 : 14) + row;
    var height = horizontal ? tall(o.height || Math.max(120, n * (16 + row) + under + 6), n * (8 + row) + under + 6, n * 72 + 40) : tall(o.height || 225 + 2.5 * row, 130, Infinity);
    var stacked = !!o.stacked && (type === "bar" || type === "hbar" || type === "area");
    var lo = 0, hi = 0;
    for (var i = 0; i < n; i++) {
      var sum = 0, neg = 0;
      d.series.forEach(function (s) {
        var v = s.values[i] || 0;
        if (stacked) v >= 0 ? (sum += v) : (neg += v);
        else {
          hi = Math.max(hi, v);
          lo = Math.min(lo, v);
        }
      });
      if (stacked) {
        hi = Math.max(hi, sum);
        lo = Math.min(lo, neg);
      }
    }
    if (o.max != null) hi = o.max;
    if (o.min != null) lo = o.min;
    var bars = type === "bar" || horizontal, every = d.series.every(function (s) { return s.values.every(function (v) { return isNaN(v) || v % 1 === 0; }); });
    var tk = ticks(lo, hi, horizontal ? Math.max(2, Math.min(5, Math.floor(width / (110 * grow)))) : 5, every);
    lo = Math.min(lo, tk[0]);
    hi = Math.max(hi, tk[tk.length - 1]);
    // The axis says its unit once, on its last mark. The numbers under each other stay in line.
    var plain = formatter(o, true), last = tk[tk.length - 1], letter = 7 * grow, unit = plain === fmt ? 0 : letter * fmt(last).replace(/^[$€£¥]/, "").slice(plain(last).length).length;
    // One series of short numbers: each stands on its bar.
    var own = bars && d.series.length === 1 ? d.series[0].values.map(function (v) { return isNaN(v) ? "" : plain(v); }) : [];
    var digits = Math.max.apply(null, own.map(function (v) { return v.length; }).concat([0]));
    var labelW = horizontal ? Math.min(width * Math.min(0.5, 0.4 * grow), 12 + letter * Math.max.apply(null, d.labels.map(function (l) { return l.length; }).concat([3]))) : 0;
    var tickW = horizontal ? 0 : 10 + Math.max(letter * fmt(last).length, unit + letter * Math.max.apply(null, tk.map(function (t) { return plain(t).length; })));
    var valued = digits && digits <= 7 && (horizontal || digits * 7.5 * grow + 4 <= (width - tickW - 12) / Math.max(1, n));
    var m = { l: horizontal ? labelW : tickW, r: horizontal && valued ? 8 + digits * 7.5 * grow : 12, t: valued && upright ? 8 + row : 12, b: under };
    var pw = width - m.l - m.r, ph = height - m.t - m.b;
    var band = (horizontal ? ph : pw) / Math.max(1, n);
    var names = horizontal ? categories(root, d.labels, m.l - 4, null, grow) : categories(root, d.labels, band, m, grow);
    if (names.some(function (l) { return l && l.second; })) ph -= 15 * grow;
    var svg = el("svg", { width: width, height: height, viewBox: "0 0 " + width + " " + height, role: "img" }, null, root);
    if (o.title) el("title", {}, null, svg).textContent = o.title;
    var scale = function (v) { return ((v - lo) / (hi - lo || 1)) * (horizontal ? pw : ph); };
    var grid = el("g", {}, null, svg);
    tk.forEach(function (t) {
      var p = scale(t);
      if (horizontal) {
        el("line", { x1: m.l + p, x2: m.l + p, y1: m.t, y2: m.t + ph }, { stroke: "var(--tessera-border,#34312d)", "stroke-width": t === 0 ? 1.2 : 0.6 }, grid);
        var tx = el("text", { x: m.l + p, y: height - 6, "text-anchor": "middle" }, null, grid);
        tx.textContent = (t === last ? fmt : plain)(t);
      } else {
        el("line", { x1: m.l, x2: m.l + pw, y1: m.t + ph - p, y2: m.t + ph - p }, { stroke: "var(--tessera-border,#34312d)", "stroke-width": t === 0 ? 1.2 : 0.6 }, grid);
        var ty = el("text", { x: m.l - 8 - (t === last ? 0 : unit), y: m.t + ph - p + 4.5 * grow, "text-anchor": "end" }, null, grid);
        ty.textContent = (t === last ? fmt : plain)(t);
      }
    });
    var marks = [], words = [];
    d.labels.forEach(function (_, i) {
      var c = band * i + band / 2, name = names[i];
      if (!name) return;
      var tx = words[i] = el("text", horizontal ? { x: m.l - 8, y: m.t + c + 4.5 * grow, "text-anchor": "end" } : { x: m.l + c, y: m.t + ph + 6 + row, "text-anchor": "middle" }, null, svg);
      tx.textContent = name.first;
      if (name.second) el("tspan", { x: m.l + c, dy: 15 * grow }, null, tx).textContent = " " + name.second;
      if (name.title) el("title", {}, null, tx).textContent = name.title;
    });
    var zero = scale(Math.max(lo, Math.min(0, hi)));
    var plot = el("g", {}, null, svg);
    // Where each column begins and ends, and its top: its values stand beside it.
    var inner = bars ? band * 0.74 : 12, tops = d.labels.map(function (_, i) {
      var v = Math.max.apply(null, d.series.map(function (s) { return s.values[i] || 0; }));
      return scale(stacked ? d.series.reduce(function (a, s) { return a + Math.max(0, s.values[i] || 0); }, 0) : v);
    });
    if (bars) {
      var k = d.series.length, bw = stacked ? inner : inner / k;
      for (var j = 0; j < n; j++) {
        var up = 0, down = 0;
        d.series.forEach(function (s, si) {
          var v = s.values[j] || 0, a, b;
          if (stacked) {
            a = v >= 0 ? up : down;
            b = a + v;
            v >= 0 ? (up = b) : (down = b);
          } else {
            a = 0;
            b = v;
          }
          var p0 = scale(Math.max(lo, a)), p1 = scale(b);
          var off = band * j + (band - inner) / 2 + (stacked ? 0 : bw * si);
          var r = stacked ? 0 : Math.min(2, bw / 3);
          var attrs = horizontal
            ? { x: m.l + Math.min(p0, p1), y: m.t + off, width: v ? Math.max(1, Math.abs(p1 - p0)) : 0, height: Math.max(1, bw), rx: r }
            : { x: m.l + off, y: m.t + ph - Math.max(p0, p1), width: Math.max(1, bw), height: v ? Math.max(1, Math.abs(p1 - p0)) : 0, rx: r };
          marks.push([j, el("rect", attrs, { fill: s.colour, transition: "opacity .12s" }, plot)]);
        });
        if (!valued || !own[j]) continue;
        var end = scale(Math.max(horizontal ? 0 : -Infinity, d.series[0].values[j])), below = d.series[0].values[j] < 0;
        var said = el("text", horizontal ? { x: m.l + end + 6, y: m.t + band * (j + 0.5) + 4.5 * grow } : { x: m.l + band * (j + 0.5), y: m.t + ph - end + (below ? 15 * grow : -6), "text-anchor": "middle" }, { transition: "opacity .12s" }, plot);
        said.setAttribute("class", "tc-value");
        said.textContent = own[j];
        marks.push([j, said]);
      }
    } else {
      var x = function (i) { return m.l + band * i + band / 2; };
      var acc = d.labels.map(function () { return 0; });
      d.series.forEach(function (s) {
        var pts = d.labels.map(function (_, i) {
          var v = s.values[i];
          var top = stacked ? acc[i] + (v || 0) : v;
          return [x(i), m.t + ph - scale(top), m.t + ph - scale(stacked ? acc[i] : Math.max(lo, 0)), v];
        });
        if (stacked) d.labels.forEach(function (_, i) { acc[i] += s.values[i] || 0; });
        var line = pts.filter(function (p) { return p[3] != null && !isNaN(p[3]); });
        var dpath = line.map(function (p, i) { return (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1); }).join("");
        if (type === "area" && line.length) {
          var back = line.slice().reverse().map(function (p) { return "L" + p[0].toFixed(1) + " " + p[2].toFixed(1); }).join("");
          el("path", { d: dpath + back + "Z" }, { fill: s.colour, "fill-opacity": 0.18 }, plot);
        }
        el("path", { d: dpath }, { fill: "none", stroke: s.colour, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }, plot);
        if (n <= 24) line.forEach(function (p) { marks.push([Math.floor((p[0] - m.l) / band), el("circle", { cx: p[0], cy: p[1], r: 3 }, { fill: s.colour, transition: "opacity .12s" }, plot)]); });
      });
    }
    legend(root, d.series);
    // Values on hover or tap: the category under the pointer is the one, the others step back.
    var t = tip(root);
    var guide = bars ? null : el("line", { y1: m.t, y2: m.t + ph }, { stroke: "var(--tessera-muted,#9b948a)", opacity: 0, "pointer-events": "none" }, svg);
    if (guide) svg.insertBefore(guide, plot);
    var hit = el("rect", { x: m.l, y: m.t, width: pw, height: ph }, { fill: "transparent" }, svg);
    var picked = -1;
    var pick = function (i) {
      picked = i;
      if (i < 0 || valued) t.hide();
      marks.forEach(function (k) { k[1].style.opacity = i < 0 || k[0] === i ? 1 : 0.4; });
      words.forEach(function (w, at) { w.setAttribute("class", at === i ? "tc-on" : ""); });
      if (!guide) return;
      guide.style.opacity = i < 0 ? 0 : 1;
      guide.setAttribute("x1", m.l + band * (i + 0.5));
      guide.setAttribute("x2", m.l + band * (i + 0.5));
    };
    var at = function (e) {
      var r = svg.getBoundingClientRect();
      var i = Math.floor((horizontal ? e.clientY - r.top - m.t : e.clientX - r.left - m.l) / band);
      // A second tap on the same one puts it back.
      if (i < 0 || i >= n || (e.type === "click" && touched && i === picked)) return pick(-1);
      pick(i);
      if (valued) return;
      var rows = d.series.map(function (s) { return [s.colour, s.name, fmt(s.values[i])]; }), c = m.l + band * (i + 0.5);
      if (horizontal) t.show(m.l + tops[i], m.l + tops[i], m.t + band * i, height, d.labels[i], rows);
      else t.show(c - inner / 2, c + inner / 2, m.t + ph - tops[i], height, d.labels[i], rows);
    };
    // A mouse points, a finger taps: what it tapped stays until it goes elsewhere. After a finger the engine goes on
    // believing in a mouse where it was, and tells of it whenever the page changes: only one that moves is one.
    var touched = false;
    var points = function (e) {
      if (e.movementX || e.movementY) touched = e.pointerType === "touch";
      return !touched && e.pointerType !== "touch";
    };
    hit.addEventListener("pointerdown", function (e) { touched = e.pointerType === "touch"; });
    hit.addEventListener("pointermove", function (e) { if (points(e)) at(e); });
    hit.addEventListener("click", at);
    hit.addEventListener("pointerleave", function (e) { if (points(e)) pick(-1); });
    root.unpick = function () { pick(-1); };
  }

  function donut(root, d, o, fmt, width, tall) {
    var s = d.series[0] || { values: [] };
    var total = s.values.reduce(function (a, b) { return a + (b > 0 ? b : 0); }, 0) || 1;
    var size = Math.min(tall, width * 0.55);
    var wrap = html("div", null, null, root);
    wrap.style.cssText = "display:flex;align-items:center;justify-content:center;gap:14px clamp(16px,5%,32px);flex-wrap:wrap";
    var svg = el("svg", { width: size, height: size, viewBox: "-1 -1 2 2", role: "img" }, null, wrap);
    if (o.title) el("title", {}, null, svg).textContent = o.title;
    var list = html("div", "tc-parts", null, wrap);
    var a0 = -Math.PI / 2;
    s.values.forEach(function (v, i) {
      if (!(v > 0)) return;
      var a1 = a0 + (v / total) * Math.PI * 2;
      var big = a1 - a0 > Math.PI ? 1 : 0;
      var p = "M" + Math.cos(a0) + " " + Math.sin(a0) + "A1 1 0 " + big + " 1 " + Math.cos(a1) + " " + Math.sin(a1) +
        "L" + 0.82 * Math.cos(a1) + " " + 0.82 * Math.sin(a1) + "A0.82 0.82 0 " + big + " 0 " + 0.82 * Math.cos(a0) + " " + 0.82 * Math.sin(a0) + "Z";
      var c = (d.series.length > 1 ? d.series[i] && d.series[i].colour : null) || colour(i);
      el("path", { d: p }, { fill: c, stroke: "var(--tessera-bg,#141312)", "stroke-width": 0.02 }, svg);
      a0 = a1;
      var k = html("div", null, null, list), share = (100 * v) / total;
      html("i", null, null, k).style.background = c;
      html("span", null, d.labels[i] || "", k);
      html("b", null, fmt(v), k);
      html("small", null, share < 1 ? "<1%" : share > 99 && share < 100 ? ">99%" : Math.round(share) + "%", k);
    });
    var mid = el("text", { x: 0, y: 0.1, "text-anchor": "middle" }, { "font-size": "0.28px", fill: "var(--tessera-fg,#ece6dc)", "font-weight": 600 }, svg);
    mid.textContent = o.total === false ? "" : fmt(total);
  }

  // On the whole window (measure.js says how much of it the page has) the charts take what the rest of the page leaves
  // them, or give some of theirs up so that all of it is seen. Charts beside each other each get all of it.
  var all = [];
  function spread() {
    var page = document.documentElement;
    var room = page.hasAttribute("data-full") ? parseFloat(page.style.getPropertyValue("--tessera-room")) || 0 : 0;
    all = all.filter(function (c) { return c.root.isConnected; });
    all.forEach(function (c) { if (c.more) c.draw((c.more = 0)); });
    var seen = all.filter(function (c) { return c.root.clientWidth; }), rows = {}, end = 0;
    if (!room || !seen.length) return;
    seen.forEach(function (c) { rows[Math.round(c.root.getBoundingClientRect().top)] = 1; });
    Array.prototype.forEach.call(document.body.children, function (e) { end = Math.max(end, e.getBoundingClientRect().bottom + scrollY); });
    end += parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
    var more = Math.floor((room - end) / Object.keys(rows).length);
    seen.forEach(function (c) { c.draw((c.more = more)); });
  }
  var due = 0;
  function spreadSoon() {
    if (!due) due = requestAnimationFrame(function () { due = 0; spread(); });
  }

  /** Draw a chart into `target` (an element or a selector); returns it. */
  function chart(target, o) {
    var root = typeof target === "string" ? document.querySelector(target) : target;
    if (!root) throw new Error("chart: no element " + target);
    addStyle();
    var c = all.filter(function (c) { return c.root === root; })[0];
    if (c) {
      // Drawn anew with something else in it: it keeps its height.
      c.o = o || {};
      c.draw(c.more);
      if (c.more) spreadSoon();
      return root;
    }
    c = { root: root, o: o || {}, more: 0, draw: function (more) { draw(root, c.o, more); } };
    all.push(c);
    c.draw(0);
    document.addEventListener("pointerdown", function (e) { if (root.unpick && !root.contains(e.target)) root.unpick(); });
    var w = root.clientWidth;
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        if (Math.abs(root.clientWidth - w) < 2) return;
        w = root.clientWidth;
        c.draw(c.more);
        if (c.more || document.documentElement.hasAttribute("data-full")) spreadSoon();
      }).observe(root);
    }
    return root;
  }
  if (window.addEventListener) window.addEventListener("tessera:full", spread);

  window.chart = chart;
  window.TesseraChart = chart;
})();
