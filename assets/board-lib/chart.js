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
// It redraws when its box changes width and shows the values on hover or tap.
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

  /** 1234 → "1.2k"; with the chart's unit or format. */
  function formatter(o) {
    if (typeof o.format === "function") return o.format;
    var unit = o.unit || "";
    var pre = /^[$€£¥]/.test(unit) ? unit : "";
    var post = pre ? "" : unit;
    return function (n) {
      if (n == null || isNaN(n)) return "–";
      var a = Math.abs(n), s;
      if (a >= 1e9) s = trim(n / 1e9) + "B";
      else if (a >= 1e6) s = trim(n / 1e6) + "M";
      else if (a >= 1e4) s = trim(n / 1e3) + "k";
      else s = Math.round(n * 100) / 100 + "";
      return pre + s + post;
    };
  }
  function trim(n) {
    return (Math.round(n * 10) / 10 + "").replace(/\.0$/, "");
  }

  /** Round tick steps covering [lo, hi]. */
  function ticks(lo, hi, count) {
    if (lo === hi) hi = lo + 1;
    var span = hi - lo, step = Math.pow(10, Math.floor(Math.log10(span / count)));
    var err = (count * step) / span;
    if (err <= 0.15) step *= 10;
    else if (err <= 0.35) step *= 5;
    else if (err <= 0.75) step *= 2;
    var out = [], start = Math.floor(lo / step) * step;
    for (var v = start; v <= hi + step * 0.5; v += step) out.push(Math.round(v / step) * step);
    return out;
  }

  var STYLE =
    ".tc{font:inherit;color:var(--tessera-fg,#ece6dc);position:relative}" +
    ".tc svg{display:block;overflow:visible}" +
    ".tc text{fill:var(--tessera-muted,#9b948a);font-size:12px}" +
    ".tc .tc-legend{display:flex;flex-wrap:wrap;gap:4px 14px;margin:0 0 8px;font-size:13px;color:var(--tessera-muted,#9b948a)}" +
    ".tc .tc-key{display:inline-flex;align-items:center;gap:6px}" +
    ".tc .tc-key i{width:10px;height:10px;border-radius:3px;display:inline-block}" +
    ".tc .tc-tip{position:absolute;pointer-events:none;background:var(--tessera-surface,#1d1b19);color:var(--tessera-fg,#ece6dc);" +
    "border:1px solid var(--tessera-border,#34312d);border-radius:8px;padding:6px 9px;font-size:12px;line-height:1.45;white-space:nowrap;" +
    "box-shadow:0 6px 18px rgba(0,0,0,.18);opacity:0;transition:opacity .12s;z-index:2}" +
    ".tc .tc-tip b{font-weight:600;color:var(--tessera-fg,#ece6dc)}" +
    ".tc .tc-tip i{width:8px;height:8px;border-radius:2px;display:inline-block;margin-right:6px}";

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

  function tip(root) {
    var t = html("div", "tc-tip", null, root);
    return {
      show: function (x, y, title, rows) {
        t.textContent = "";
        html("b", null, title, t);
        rows.forEach(function (r) {
          var line = html("div", null, null, t);
          html("i", null, null, line).style.background = r[0];
          line.appendChild(document.createTextNode(r[1]));
        });
        var w = root.clientWidth, tw = t.offsetWidth;
        t.style.left = Math.max(0, Math.min(w - tw, x - tw / 2)) + "px";
        t.style.top = Math.max(0, y - t.offsetHeight - 10) + "px";
        t.style.opacity = "1";
      },
      hide: function () {
        t.style.opacity = "0";
      },
    };
  }

  function draw(root, o) {
    root.textContent = "";
    root.className = "tc" + (o.className ? " " + o.className : "");
    var d = normalise(o), fmt = formatter(o), type = o.type || "bar";
    var width = Math.max(200, root.clientWidth || 600);
    if (type === "donut" || type === "pie") return donut(root, d, o, fmt, width);
    legend(root, d.series);
    var horizontal = type === "hbar";
    var n = d.labels.length;
    var height = o.height || (horizontal ? Math.max(120, n * 30 + 28) : 260);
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
    var tk = ticks(lo, hi, horizontal ? Math.max(2, Math.floor(width / 110)) : 5);
    lo = Math.min(lo, tk[0]);
    hi = Math.max(hi, tk[tk.length - 1]);
    var labelW = horizontal ? Math.min(width * 0.4, 12 + 7 * Math.max.apply(null, d.labels.map(function (l) { return l.length; }).concat([3]))) : 0;
    var tickW = horizontal ? 0 : 10 + 7 * Math.max.apply(null, tk.map(function (t) { return fmt(t).length; }));
    var m = { l: horizontal ? labelW : tickW, r: 12, t: 8, b: horizontal ? 22 : 28 };
    var pw = width - m.l - m.r, ph = height - m.t - m.b;
    var svg = el("svg", { width: width, height: height, viewBox: "0 0 " + width + " " + height, role: "img" }, null, root);
    if (o.title) el("title", {}, null, svg).textContent = o.title;
    var scale = function (v) { return ((v - lo) / (hi - lo || 1)) * (horizontal ? pw : ph); };
    var grid = el("g", {}, null, svg);
    tk.forEach(function (t) {
      var p = scale(t);
      if (horizontal) {
        el("line", { x1: m.l + p, x2: m.l + p, y1: m.t, y2: m.t + ph }, { stroke: "var(--tessera-border,#34312d)", "stroke-width": t === 0 ? 1.2 : 0.6 }, grid);
        var tx = el("text", { x: m.l + p, y: height - 6, "text-anchor": "middle" }, null, grid);
        tx.textContent = fmt(t);
      } else {
        el("line", { x1: m.l, x2: m.l + pw, y1: m.t + ph - p, y2: m.t + ph - p }, { stroke: "var(--tessera-border,#34312d)", "stroke-width": t === 0 ? 1.2 : 0.6 }, grid);
        var ty = el("text", { x: m.l - 8, y: m.t + ph - p + 4, "text-anchor": "end" }, null, grid);
        ty.textContent = fmt(t);
      }
    });
    var band = (horizontal ? ph : pw) / Math.max(1, n);
    // Category labels: every one that fits.
    var every = horizontal ? 1 : Math.max(1, Math.ceil((n * 7 * Math.max.apply(null, d.labels.map(function (l) { return l.length; }).concat([1])) + n * 10) / pw));
    d.labels.forEach(function (l, i) {
      if (i % every) return;
      var c = band * i + band / 2;
      var t = horizontal
        ? el("text", { x: m.l - 8, y: m.t + c + 4, "text-anchor": "end" }, null, svg)
        : el("text", { x: m.l + c, y: height - 8, "text-anchor": "middle" }, null, svg);
      t.textContent = l;
    });
    var zero = scale(Math.max(lo, Math.min(0, hi)));
    var plot = el("g", {}, null, svg);
    if (type === "bar" || type === "hbar") {
      var k = d.series.length, inner = band * 0.72, bw = stacked ? inner : inner / k;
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
          var r = Math.min(4, bw / 3);
          var attrs = horizontal
            ? { x: m.l + Math.min(p0, p1), y: m.t + off, width: Math.max(1, Math.abs(p1 - p0)), height: Math.max(1, bw - 2), rx: r }
            : { x: m.l + off, y: m.t + ph - Math.max(p0, p1), width: Math.max(1, bw - 2), height: Math.max(1, Math.abs(p1 - p0)), rx: r };
          el("rect", attrs, { fill: s.colour }, plot);
        });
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
        el("path", { d: dpath }, { fill: "none", stroke: s.colour, "stroke-width": 2.2, "stroke-linejoin": "round", "stroke-linecap": "round" }, plot);
        if (n <= 24) line.forEach(function (p) { el("circle", { cx: p[0], cy: p[1], r: 3 }, { fill: s.colour }, plot); });
      });
    }
    // Values on hover or tap: the category under the pointer.
    var t = tip(root);
    var guide = el("rect", { width: horizontal ? pw : Math.max(1, band), height: horizontal ? Math.max(1, band) : ph, x: m.l, y: m.t }, { fill: "var(--tessera-fg,#fff)", "fill-opacity": 0, "pointer-events": "none" }, svg);
    var hit = el("rect", { x: m.l, y: m.t, width: pw, height: ph }, { fill: "transparent" }, svg);
    var at = function (e) {
      var r = svg.getBoundingClientRect();
      var pos = horizontal ? e.clientY - r.top - m.t : e.clientX - r.left - m.l;
      var i = Math.floor(pos / band);
      if (i < 0 || i >= n) return t.hide();
      guide.setAttribute(horizontal ? "y" : "x", (horizontal ? m.t : m.l) + band * i);
      guide.style.setProperty("fill-opacity", "0.05");
      var rows = d.series.map(function (s) { return [s.colour, (s.name ? s.name + ": " : "") + fmt(s.values[i])]; });
      var box = root.getBoundingClientRect();
      t.show(e.clientX - box.left, e.clientY - box.top, d.labels[i], rows);
    };
    hit.addEventListener("pointermove", at);
    hit.addEventListener("pointerdown", at);
    hit.addEventListener("pointerleave", function () {
      t.hide();
      guide.style.setProperty("fill-opacity", "0");
    });
  }

  function donut(root, d, o, fmt, width) {
    var s = d.series[0] || { values: [] };
    var total = s.values.reduce(function (a, b) { return a + (b > 0 ? b : 0); }, 0) || 1;
    var size = Math.min(o.height || 220, width * 0.55);
    var wrap = html("div", null, null, root);
    wrap.style.cssText = "display:flex;align-items:center;gap:20px;flex-wrap:wrap";
    var svg = el("svg", { width: size, height: size, viewBox: "-1 -1 2 2", role: "img" }, null, wrap);
    if (o.title) el("title", {}, null, svg).textContent = o.title;
    var list = html("div", "tc-legend", null, wrap);
    list.style.cssText = "flex-direction:column;gap:6px;margin:0";
    var a0 = -Math.PI / 2;
    s.values.forEach(function (v, i) {
      if (!(v > 0)) return;
      var a1 = a0 + (v / total) * Math.PI * 2;
      var big = a1 - a0 > Math.PI ? 1 : 0;
      var p = "M" + Math.cos(a0) + " " + Math.sin(a0) + "A1 1 0 " + big + " 1 " + Math.cos(a1) + " " + Math.sin(a1) +
        "L" + 0.62 * Math.cos(a1) + " " + 0.62 * Math.sin(a1) + "A0.62 0.62 0 " + big + " 0 " + 0.62 * Math.cos(a0) + " " + 0.62 * Math.sin(a0) + "Z";
      var c = (d.series.length > 1 ? d.series[i] && d.series[i].colour : null) || colour(i);
      el("path", { d: p }, { fill: c, stroke: "var(--tessera-bg,#141312)", "stroke-width": 0.02 }, svg);
      a0 = a1;
      var k = html("span", "tc-key", null, list);
      html("i", null, null, k).style.background = c;
      k.appendChild(document.createTextNode((d.labels[i] || "") + "  " + fmt(v) + " (" + Math.round((v / total) * 100) + "%)"));
    });
    var mid = el("text", { x: 0, y: 0.1, "text-anchor": "middle" }, { "font-size": "0.28px", fill: "var(--tessera-fg,#ece6dc)", "font-weight": 600 }, svg);
    mid.textContent = o.total === false ? "" : fmt(total);
  }

  /** Draw a chart into `target` (an element or a selector); returns it. */
  function chart(target, o) {
    var root = typeof target === "string" ? document.querySelector(target) : target;
    if (!root) throw new Error("chart: no element " + target);
    addStyle();
    o = o || {};
    draw(root, o);
    var w = root.clientWidth;
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        if (Math.abs(root.clientWidth - w) < 2) return;
        w = root.clientWidth;
        draw(root, o);
      }).observe(root);
    }
    return root;
  }

  window.chart = chart;
  window.TesseraChart = chart;
})();
