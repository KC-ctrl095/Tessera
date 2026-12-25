import * as THREE from 'three';

window.m3dStarted = true;
const root = document.getElementById('m3d');
const $ = (s) => root.querySelector(s);
const data = JSON.parse(document.getElementById('m3d-data').textContent);
const doc = document.documentElement;
const stage = $('.m-stage'), canvas = $('canvas');
// This page can use any height, so an enlarged view gives it all of it.
doc.setAttribute('data-fill', '');
// Not drawn inside the chat (a window of its own): take the whole window.
if (getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)') doc.setAttribute('data-full', '');
const full = () => doc.hasAttribute('data-full');
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

const DEG = Math.PI / 180;
const HOME = { az: 32 * DEG, el: 27 * DEG };
const FOV = 24;

function colour(name, fallback) {
  const v = getComputedStyle(doc).getPropertyValue('--tessera-' + name).trim();
  return new THREE.Color(/^#[0-9a-f]{3,4}$/i.test(v) ? v.slice(0, 4) : /^#[0-9a-f]{6}/i.test(v) ? v.slice(0, 7) : fallback);
}
const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
const dark = lum(colour('fg', '#ece6dc')) > 0.4;

function cannot(text) {
  const p = $('.m-fail');
  p.textContent = text;
  p.hidden = false;
  canvas.hidden = true;
  $('.m-tools').hidden = true;
}

async function unpack(text) {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Points about the part's own middle: three runs of 16-bit differences. */
function points(bytes, part) {
  const n = part.v, out = new Float32Array(n * 3);
  for (let k = 0; k < 3; k++) {
    const step = (part.max[k] - part.min[k]) / 65535, half = (part.max[k] - part.min[k]) / 2;
    let q = 0;
    for (let i = 0; i < n; i++) {
      const at = (k * n + i) * 2;
      q = (q + (bytes[at] | (bytes[at + 1] << 8))) & 0xffff;
      out[i * 3 + k] = q * step - half;
    }
  }
  return out;
}

function corners(bytes, count) {
  const out = new Uint32Array(count);
  let at = 0, last = 0;
  for (let i = 0; i < count; i++) {
    let n = 0, scale = 1, b;
    do {
      b = bytes[at++];
      n += (b & 127) * scale;
      scale *= 128;
    } while (b & 128);
    last += n % 2 ? -(n + 1) / 2 : n / 2;
    out[i] = last;
  }
  return out;
}

/** Triangles with their own corners, smooth across shallow bends and sharp
 * across edges, and the lines along those edges. */
function shape(P, I) {
  const faces = I.length / 3, V = P.length / 3;
  const area = new Float32Array(faces * 3), unit = new Float32Array(faces * 3);
  for (let t = 0; t < faces; t++) {
    const a = I[3 * t] * 3, b = I[3 * t + 1] * 3, c = I[3 * t + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const len = Math.hypot(...n) || 1;
    for (let k = 0; k < 3; k++) {
      area[3 * t + k] = n[k];
      unit[3 * t + k] = n[k] / len;
    }
  }
  const from = new Uint32Array(V + 1);
  for (const v of I) from[v + 1]++;
  for (let v = 0; v < V; v++) from[v + 1] += from[v];
  const next = from.slice(0, V), around = new Uint32Array(I.length);
  for (let i = 0; i < I.length; i++) around[next[I[i]]++] = (i / 3) | 0;
  const bend = (t, u) => unit[3 * t] * unit[3 * u] + unit[3 * t + 1] * unit[3 * u + 1] + unit[3 * t + 2] * unit[3 * u + 2];
  const soft = Math.cos(33 * DEG), sharp = Math.cos(30 * DEG);
  const position = new Float32Array(faces * 9), normal = new Float32Array(faces * 9);
  for (let i = 0; i < I.length; i++) {
    const v = I[i], t = (i / 3) | 0;
    let x = 0, y = 0, z = 0;
    for (let k = from[v]; k < from[v + 1]; k++) {
      const u = around[k];
      if (u !== t && bend(t, u) < soft) continue;
      x += area[3 * u];
      y += area[3 * u + 1];
      z += area[3 * u + 2];
    }
    const len = Math.hypot(x, y, z) || 1;
    position.set(P.subarray(3 * v, 3 * v + 3), 3 * i);
    normal[3 * i] = x / len;
    normal[3 * i + 1] = y / len;
    normal[3 * i + 2] = z / len;
  }
  const open = new Map(), lines = [];
  const line = (a, b) => lines.push(P[3 * a], P[3 * a + 1], P[3 * a + 2], P[3 * b], P[3 * b + 1], P[3 * b + 2]);
  for (let t = 0; t < faces; t++) {
    for (let k = 0; k < 3; k++) {
      const a = I[3 * t + k], b = I[3 * t + ((k + 1) % 3)];
      const key = a < b ? a * V + b : b * V + a;
      const u = open.get(key);
      if (u === undefined) open.set(key, t);
      else {
        open.delete(key);
        if (bend(t, u) < sharp) line(a, b);
      }
    }
  }
  for (const key of open.keys()) line(Math.floor(key / V), key % V);
  // A surface that is creases everywhere would only turn dark under its lines.
  return { position, normal, lines: lines.length / 6 > faces * 0.5 ? [] : lines };
}

const HATCH = `
uniform vec3 color;
uniform float pitch;
void main() {
  float d = fract((gl_FragCoord.x + gl_FragCoord.y) / pitch);
  float s = smoothstep(0.0, 0.1, d) - smoothstep(0.3, 0.4, d);
  gl_FragColor = vec4(mix(color * 0.62, color * 0.36, s), 1.0);
  #include <colorspace_fragment>
}`;
const PLAIN = `void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const FLOOR_AT = `
varying vec2 at;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  at = world.xy;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;
const FLOOR = `
uniform vec3 color;
uniform vec2 centre;
uniform float cell, radius, strength;
varying vec2 at;
void main() {
  vec2 p = at / cell;
  vec2 g = abs(fract(p - 0.5) - 0.5) / fwidth(p);
  float line = 1.0 - min(min(g.x, g.y), 1.0);
  float fade = 1.0 - smoothstep(0.25, 1.0, length(at - centre) / radius);
  gl_FragColor = vec4(color, line * fade * strength);
  #include <colorspace_fragment>
}`;

async function start() {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, stencil: true, preserveDrawingBuffer: true });
  } catch {
    return cannot('This device can’t draw 3D here.');
  }
  if (!window.DecompressionStream) return cannot('This device is too old to open the model.');
  renderer.setClearColor(0x000000, 0);
  renderer.localClippingEnabled = true;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 4 / 3, 0.1, 1000);
  camera.up.set(0, 0, 1);
  const sky = new THREE.HemisphereLight(0xffffff, 0x50555e, dark ? 1.7 : 2.0);
  sky.position.set(0, 0, 1);
  const key = new THREE.DirectionalLight(0xffffff, dark ? 1.5 : 1.3);
  key.position.set(-0.5, 0.8, 0.6);
  key.target.position.set(0, 0, -1);
  camera.add(key, key.target);
  scene.add(sky, camera);

  const plane = new THREE.Plane();
  const planes = [];
  const count = data.parts.length;

  const shade = (hex) => {
    const c = new THREE.Color(hex);
    // Black filament on a black ground, or white on white, still has to be seen.
    if (dark && lum(c) < 0.045) c.lerp(new THREE.Color('#6a6f78'), 0.45);
    if (!dark && lum(c) > 0.75) c.lerp(new THREE.Color('#aab0ba'), 0.3);
    return c;
  };
  const edgeOf = (c) => (lum(c) < 0.07 ? c.clone().lerp(new THREE.Color(0xffffff), 0.28) : c.clone().multiplyScalar(0.16));

  // Faces of two parts in one plane would flicker: the smaller part is drawn
  // in front (a screw flush in its lid).
  const volume = (p) => p.min.reduce((n, lo, k) => n * Math.max(p.max[k] - lo, 0.1), 1);
  const bySize = data.parts.map((_, i) => i).sort((a, b) => volume(data.parts[a]) - volume(data.parts[b]));

  const parts = [];
  for (let i = 0; i < count; i++) {
    const p = data.parts[i];
    const [pos, idx] = await Promise.all([unpack(p.p), unpack(p.i)]);
    const s = shape(points(pos, p), corners(idx, p.t * 3));
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(s.position, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(s.normal, 3));
    let paint = null;
    if (p.paint) {
      paint = await unpack(p.paint);
      geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(p.t * 9), 3));
    }
    // Capped: the step back stays far below a printed wall.
    const rank = Math.min(bySize.indexOf(i), 12);
    const material = new THREE.MeshLambertMaterial({ vertexColors: !!paint, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1 + 0.5 * rank, polygonOffsetUnits: 1 + 16 * rank, clippingPlanes: planes });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = 1000;
    const edges = new THREE.LineSegments(
      new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(s.lines, 3)),
      new THREE.LineBasicMaterial({ transparent: true, opacity: 0.9, clippingPlanes: planes }),
    );
    const group = new THREE.Group();
    group.add(mesh, edges);
    scene.add(group);
    const part = {
      group, material, edges, geometry, paint, pal: p.pal,
      min: new THREE.Vector3(...p.min), max: new THREE.Vector3(...p.max),
      middle: new THREE.Vector3(...p.min).add(new THREE.Vector3(...p.max)).multiplyScalar(0.5),
      cap: null, fill: [], hex: '',
    };
    if (p.cap) {
      // Counting the faces behind and in front of the cut plane marks the
      // pixels where the plane is inside the solid; the sheet fills those.
      const mark = (side, op) => {
        const m = new THREE.MeshBasicMaterial({ side, colorWrite: false, depthWrite: false, depthTest: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, clippingPlanes: planes });
        m.stencilFail = m.stencilZFail = m.stencilZPass = op;
        const x = new THREE.Mesh(geometry, m);
        x.renderOrder = i * 3 + 1;
        x.visible = false;
        group.add(x);
        part.fill.push(x);
      };
      if (p.cap === 2) {
        mark(THREE.BackSide, THREE.IncrementWrapStencilOp);
        mark(THREE.FrontSide, THREE.DecrementWrapStencilOp);
      } else mark(THREE.DoubleSide, THREE.InvertStencilOp);
      const sheet = new THREE.ShaderMaterial({ uniforms: { color: { value: new THREE.Color() }, pitch: { value: 9 } }, vertexShader: PLAIN, fragmentShader: HATCH, side: THREE.DoubleSide, stencilWrite: true, stencilFunc: THREE.NotEqualStencilFunc, stencilRef: 0 });
      sheet.stencilFail = sheet.stencilZFail = sheet.stencilZPass = THREE.ReplaceStencilOp;
      part.cap = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), sheet);
      part.cap.renderOrder = i * 3 + 2;
      part.cap.visible = false;
      scene.add(part.cap);
    }
    parts.push(part);
  }

  function paintPart(part, hex) {
    if (part.hex === hex) return;
    part.hex = hex;
    const c = shade(hex);
    if (part.paint) {
      const out = part.geometry.getAttribute('color');
      const list = part.pal.map(shade);
      for (let t = 0; t < part.paint.length; t++) {
        const k = list[part.paint[t]] ?? c;
        for (let v = 0; v < 3; v++) out.setXYZ(3 * t + v, k.r, k.g, k.b);
      }
      out.needsUpdate = true;
    } else part.material.color.copy(c);
    part.edges.material.color.copy(edgeOf(c));
    part.cap?.material.uniforms.color.value.copy(c);
  }

  // ---- where everything is ----
  const states = data.states;
  let step = 0;
  const override = new Array(count).fill(null);
  const now = { o: states[0].o.map((v) => v.slice()), r: states[0].r.map((v) => v.slice()), h: states[0].h.slice() };
  const hidden = (i) => override[i] ?? now.h[i];
  const view = { az: HOME.az, el: HOME.el, zoom: 1, pan: new THREE.Vector3() };
  const frame = { target: new THREE.Vector3(), dist: 100 };
  const cut = { on: !!data.cut, axis: data.cut?.axis ?? 1, at: data.cut?.at ?? null, above: data.cut?.above ?? true };

  function place() {
    for (let i = 0; i < count; i++) {
      const p = parts[i];
      p.group.position.copy(p.middle).add(new THREE.Vector3(...now.o[i]));
      p.group.rotation.set(now.r[i][0] * DEG, now.r[i][1] * DEG, now.r[i][2] * DEG, 'ZYX');
      p.group.visible = !hidden(i);
    }
  }

  /** The eight corners of each shown part's box, where `state` has it. */
  function outline(state, seen) {
    const out = [];
    const any = parts.some((_, i) => !seen(i));
    parts.forEach((p, i) => {
      if (any && seen(i)) return;
      const turn = new THREE.Euler(state.r[i][0] * DEG, state.r[i][1] * DEG, state.r[i][2] * DEG, 'ZYX');
      const at = p.middle.clone().add(new THREE.Vector3(...state.o[i]));
      const half = p.max.clone().sub(p.min).multiplyScalar(0.5);
      for (let c = 0; c < 8; c++) {
        out.push(new THREE.Vector3(c & 1 ? half.x : -half.x, c & 2 ? half.y : -half.y, c & 4 ? half.z : -half.z).applyEuler(turn).add(at));
      }
    });
    return out;
  }
  const boxOf = (pts) => new THREE.Box3().setFromPoints(pts);
  const home = boxOf(outline(states[0], (i) => states[0].h[i]));
  const size = home.getSize(new THREE.Vector3());
  const reach = Math.max(size.length(), 1e-3);

  const toCamera = (az, el) => new THREE.Vector3(Math.sin(az) * Math.cos(el), -Math.cos(az) * Math.cos(el), Math.sin(el));
  const axes = $('.m-axes'), cutbar = $('.m-cutbar');
  let width = 0, height = 0, bar = 0, top = 0, side = 0;

  /** The distance from which all of `pts` is inside the view with a margin. */
  function fitting(pts, az = view.az, el = view.el) {
    const target = boxOf(pts).getCenter(new THREE.Vector3());
    const dir = toCamera(az, el);
    const right = new THREE.Vector3(0, 0, 1).cross(dir).normalize();
    const up = dir.clone().cross(right);
    const half = Math.tan((FOV / 2) * DEG);
    // Room for the buttons above and the size line (or the cut bar) below.
    const usable = Math.max(0.4, (height - (bar ? bar + top + 12 : 44)) / (height || 1));
    const free = Math.max(0.4, 1 - side / (width || 1));
    const tanV = half * usable * 0.92, tanH = half * ((width || 4) / (height || 3)) * free * 0.92;
    let dist = 0;
    const r = new THREE.Vector3();
    // Perspective makes the near half larger than the far one: after each fit,
    // the aim moves to the middle of the picture and the distance is found again.
    for (let round = 0; round < 4; round++) {
      dist = reach * 0.2;
      for (const p of pts) {
        r.copy(p).sub(target);
        const z = r.dot(dir);
        dist = Math.max(dist, z + Math.abs(r.dot(right)) / tanH, z + Math.abs(r.dot(up)) / tanV);
      }
      if (round === 3) break;
      let left = Infinity, rightmost = -Infinity, low = Infinity, high = -Infinity;
      for (const p of pts) {
        r.copy(p).sub(target);
        const depth = dist - r.dot(dir);
        const x = r.dot(right) / depth, y = r.dot(up) / depth;
        left = Math.min(left, x);
        rightmost = Math.max(rightmost, x);
        low = Math.min(low, y);
        high = Math.max(high, y);
      }
      target.addScaledVector(right, ((left + rightmost) / 2) * dist).addScaledVector(up, ((low + high) / 2) * dist);
    }
    return { target, dist };
  }
  function refit() {
    Object.assign(frame, fitting(outline(now, hidden)));
  }

  // ---- the ground ----
  const cell = [1, 5, 10, 50, 100, 500, 1000].find((c) => Math.max(size.x, size.y, size.z) / c <= 14) ?? 1000;
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.ShaderMaterial({
      uniforms: {
        color: { value: colour('muted', '#9b948a') },
        centre: { value: new THREE.Vector2((home.min.x + home.max.x) / 2, (home.min.y + home.max.y) / 2) },
        cell: { value: cell },
        radius: { value: Math.max(size.x, size.y, size.z) * 0.85 + cell },
        strength: { value: dark ? 0.24 : 0.36 },
      },
      vertexShader: FLOOR_AT, fragmentShader: FLOOR, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    }),
  );
  ground.scale.setScalar(2 * ground.material.uniforms.radius.value);
  ground.position.set(ground.material.uniforms.centre.value.x, ground.material.uniforms.centre.value.y, home.min.z - reach * 0.002);
  scene.add(ground);

  // ---- drawing, only when something changed ----
  let pending = 0, onScreen = true, stale = false, tween = null;
  window.m3dFrames = 0;
  function draw() {
    if (!onScreen) stale = true;
    else if (!pending) pending = requestAnimationFrame(render);
  }

  // The card tells the app how it is looked at, so the enlarged copy can open that way.
  let told = '';
  function tell() {
    // A card that showed all of the model gives a larger view, of another shape, that does too.
    const zoom = view.zoom < 1 && Object.values(window.model3d.reach()).every((v) => v > -0.02 && v < 1.02) ? 1 : view.zoom;
    const text = [step, ...[view.az, view.el, zoom, ...view.pan.toArray()].map((v) => v.toFixed(3)), +cut.on, cut.axis, +cut.above, cut.at?.toFixed(2) ?? '', override.map((h) => (h === null ? '-' : +h)).join('')].join(',');
    if (!full() && text !== told && text.length <= 600) parent.postMessage({ tessera: 'view', view: (told = text) }, '*');
  }

  function render(time) {
    pending = 0;
    window.m3dFrames++;
    if (tween) advance(time);
    place();
    const dist = frame.dist * view.zoom;
    const target = frame.target.clone().add(view.pan);
    camera.position.copy(toCamera(view.az, view.el)).multiplyScalar(dist).add(target);
    camera.lookAt(target);
    camera.near = Math.max(dist - reach * 3, dist / 100);
    camera.far = dist + reach * 6;
    camera.updateProjectionMatrix();
    cutting();
    renderer.render(scene, camera);
    const moved = view.az !== HOME.az || view.el !== HOME.el || view.zoom !== 1 || view.pan.lengthSq() > 0;
    const reset = $('.m-reset');
    if (reset.hidden === moved) reset.hidden = !moved;
    if (tween) draw();
    tell();
  }

  // ---- the cut ----
  const AXIS = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
  const slider = $('.m-cutbar input'), readout = $('.m-cutbar output');
  let span = [0, 1];
  function cutting() {
    planes.length = 0;
    for (const p of parts) {
      for (const x of p.fill) x.visible = cut.on;
      if (p.cap) p.cap.visible = cut.on && p.group.visible;
    }
    if (!cut.on) return;
    const n = AXIS[cut.axis].clone().multiplyScalar(cut.above ? 1 : -1);
    plane.set(n, cut.above ? -cut.at : cut.at);
    planes.push(plane);
    const turn = new THREE.Quaternion().setFromUnitVectors(AXIS[2], AXIS[cut.axis]);
    for (const p of parts) {
      if (!p.cap) continue;
      p.cap.quaternion.copy(turn);
      p.cap.position.copy(p.group.position).setComponent(cut.axis, cut.at);
      p.cap.scale.setScalar(p.max.distanceTo(p.min) * 1.05);
      p.cap.material.uniforms.pitch.value = 7 * renderer.getPixelRatio();
    }
  }
  // Materials keep the same list, so turning the cut on or off recompiles them.
  function recompile() {
    scene.traverse((o) => {
      if (o.material?.clippingPlanes === planes) o.material.needsUpdate = true;
    });
  }
  function range() {
    const b = boxOf(outline(now, hidden));
    const lo = b.min.getComponent(cut.axis), hi = b.max.getComponent(cut.axis);
    span = [lo, Math.max(hi, lo + 1e-3)];
  }
  function sliderShows() {
    slider.value = String(Math.round(((cut.at - span[0]) / (span[1] - span[0])) * 1000));
    const text = `${(Math.round(cut.at * 10) / 10).toFixed(1)} mm`;
    readout.value = text;
    slider.setAttribute('aria-valuetext', text);
  }
  function cutUi() {
    $('.m-cut').setAttribute('aria-pressed', String(cut.on));
    axes.hidden = cutbar.hidden = !cut.on;
    $('.m-size').hidden = cut.on;
    stage.classList.toggle('m-cutting', cut.on);
    [...axes.children].forEach((b, i) => b.setAttribute('aria-pressed', String(i === cut.axis)));
    if (cut.on) {
      range();
      if (cut.at === null) cut.at = (span[0] + span[1]) / 2;
      sliderShows();
    }
    lift();
    refit();
    draw();
  }
  /** The picture moves to the middle of what the cut's controls and the list
   * of parts leave free. */
  function lift() {
    side = many && !legend.hidden && legend.parentNode === stage ? legend.offsetWidth : 0;
    bar = cut.on ? cutbar.offsetHeight : 0;
    top = cut.on ? axes.offsetHeight : 0;
    // The smaller picture above the list also keeps clear of its buttons.
    if (!cut.on && root.classList.contains('m-listing')) {
      bar = 18;
      top = $('.m-tools').offsetHeight;
    }
    stage.style.setProperty('--bar', `${bar}px`);
    if (bar || side) camera.setViewOffset(width, height, side / 2, (bar - top) / 2, width, height);
    else camera.clearViewOffset();
  }
  $('.m-cut').addEventListener('click', () => {
    cut.on = !cut.on;
    cutUi();
    recompile();
    draw();
  });
  [...axes.children].forEach((b, i) => b.addEventListener('click', () => {
    if (cut.axis !== i) {
      cut.axis = i;
      cut.at = null;
      cut.above = i === 1;
    }
    cutUi();
  }));
  slider.addEventListener('input', () => {
    cut.at = span[0] + (slider.value / 1000) * (span[1] - span[0]);
    sliderShows();
    draw();
  });
  $('.m-flip').addEventListener('click', () => {
    cut.above = !cut.above;
    draw();
  });

  // ---- parts ----
  const legend = $('.m-legend');
  function legendShows() {
    legend?.querySelectorAll('button').forEach((b) => {
      const shown = b.dataset.parts.split(',').some((i) => !hidden(+i));
      b.setAttribute('aria-pressed', String(shown));
    });
  }
  legend?.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const members = b.dataset.parts.split(',').map(Number);
    const hide = members.some((i) => !hidden(i));
    for (const i of members) override[i] = hide;
    b.querySelector('i').style.setProperty('--c', states[step].c[members[0]]);
    legendShows();
    if (cut.on) range();
    draw();
  });
  // A long list lies beside the model, which moves over for it. On a narrow
  // screen it goes under the picture instead, and the picture makes the room:
  // the chat doesn't resize the page again.
  const many = $('.m-parts');
  const openList = (open) => {
    const under = open && stage.clientWidth < 520;
    root.style.height = under ? `${root.getBoundingClientRect().height}px` : '';
    root.classList.toggle('m-listing', under);
    if (under) stage.after(legend);
    else if (!open) stage.append(legend);
    legend.hidden = !open;
    many.setAttribute('aria-expanded', String(open));
    lift();
    refit();
    draw();
  };
  many?.addEventListener('click', () => openList(legend.hidden));

  // ---- steps ----
  const counter = $('.m-count'), texts = root.querySelectorAll('.m-texts p');
  let playing = 0;
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
  const mix = (a, b, t) => a.map((v, i) => v.map((x, k) => x + (b[i][k] - x) * t));

  function go(k) {
    step = Math.max(0, Math.min(states.length - 1, k));
    const to = states[step];
    // What appears is there for the glide; what goes, goes when it ends.
    now.h = now.h.map((h, i) => h && to.h[i]);
    parts.forEach((p, i) => paintPart(p, to.c[i]));
    const seen = (i) => override[i] ?? to.h[i];
    tween = {
      from: { o: now.o, r: now.r, target: frame.target.clone(), dist: frame.dist },
      to, fit: fitting(outline(to, seen)), start: 0, time: still ? 0 : 800,
    };
    counter.textContent = `${step}/${states.length - 1}`;
    counter.hidden = step === 0;
    texts.forEach((t, i) => (i === step ? t.setAttribute('aria-current', 'step') : t.removeAttribute('aria-current')));
    legend?.querySelectorAll('button').forEach((b) => b.querySelector('i').style.setProperty('--c', to.c[+b.dataset.parts.split(',')[0]]));
    $('.m-back').disabled = step === 0;
    $('.m-next').disabled = step === states.length - 1;
    // Out of view there is nothing to watch it glide: it is there at once.
    if (!onScreen) {
      tween.time = 0;
      advance(1);
    }
    draw();
  }

  function advance(time) {
    const w = tween;
    if (!w.start) w.start = time;
    const t = w.time ? Math.min(1, (time - w.start) / w.time) : 1;
    const e = ease(t);
    now.o = mix(w.from.o, w.to.o, e);
    now.r = mix(w.from.r, w.to.r, e);
    frame.target.lerpVectors(w.from.target, w.fit.target, e);
    frame.dist = w.from.dist + (w.fit.dist - w.from.dist) * e;
    if (t === 1) {
      tween = null;
      now.h = w.to.h.slice();
      legendShows();
      if (cut.on) {
        range();
        sliderShows();
      }
    }
  }

  const play = $('.m-play');
  function pause() {
    clearTimeout(playing);
    playing = 0;
    play?.classList.remove('m-on');
    play?.setAttribute('aria-label', 'Play the steps');
  }
  function playOn() {
    if (step >= states.length - 1) return pause();
    go(step + 1);
    playing = setTimeout(playOn, 2000);
  }
  if (states.length > 1) {
    play.addEventListener('click', () => {
      if (playing) return pause();
      play.classList.add('m-on');
      play.setAttribute('aria-label', 'Pause');
      const again = step >= states.length - 1;
      if (again) go(0);
      playing = setTimeout(playOn, again ? 1200 : 0);
    });
    $('.m-back').addEventListener('click', () => { pause(); go(step - 1); });
    $('.m-next').addEventListener('click', () => { pause(); go(step + 1); });
  }

  // ---- hands, mouse and keys ----
  const pointers = new Map();
  let gesture = null, armed = false, tapped = null;
  const turnBy = (dx, dy) => {
    view.az -= dx * 0.009;
    view.el = Math.max(-89 * DEG, Math.min(89 * DEG, view.el + dy * 0.009));
  };
  const zoomBy = (f) => (view.zoom = Math.max(0.12, Math.min(5, view.zoom * f)));
  const panBy = (dx, dy) => {
    const mm = (2 * frame.dist * view.zoom * Math.tan((FOV / 2) * DEG)) / (height || 1);
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    view.pan.addScaledVector(right, -dx * mm).addScaledVector(up, dy * mm);
  };
  function reset() {
    Object.assign(view, { az: HOME.az, el: HOME.el, zoom: 1 });
    view.pan.set(0, 0, 0);
    refit();
    draw();
  }
  const spread = () => {
    const [a, b] = [...pointers.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };

  canvas.addEventListener('pointerdown', (e) => {
    // Beside the model the list is in the way of a drag; under it, it stays.
    if (many && !legend.hidden && legend.parentNode === stage) openList(false);
    const mouse = e.pointerType === 'mouse';
    if (mouse) armed = true;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    gesture = {
      x: e.clientX, y: e.clientY, moved: false,
      // A finger's direction decides: sideways turns, up or down scrolls the chat.
      mode: pointers.size > 1 ? 'two' : mouse ? (e.button === 0 && !e.shiftKey ? 'turn' : 'pan') : null,
    };
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p || !gesture) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (pointers.size > 1) {
      const before = spread();
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const after = spread();
      if (before.d > 8 && after.d > 8) zoomBy(before.d / after.d);
      panBy(after.x - before.x, after.y - before.y);
      gesture.moved = true;
      return draw();
    }
    if (!gesture.mode) {
      const tx = e.clientX - gesture.x, ty = e.clientY - gesture.y;
      if (Math.hypot(tx, ty) < 6) return;
      gesture.mode = full() || Math.abs(tx) > Math.abs(ty) ? 'turn' : 'scroll';
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (Math.abs(e.clientX - gesture.x) + Math.abs(e.clientY - gesture.y) > 4) gesture.moved = true;
    // Two fingers that became one don't start turning.
    if (gesture.mode === 'turn') turnBy(dx, dy);
    else if (gesture.mode === 'pan') panBy(dx, dy);
    else return;
    draw();
  });
  const release = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    if (e.type === 'pointerup' && e.pointerType !== 'mouse' && gesture && !gesture.moved && !pointers.size) {
      const t = { time: e.timeStamp, x: e.clientX, y: e.clientY };
      if (tapped && t.time - tapped.time < 350 && Math.hypot(t.x - tapped.x, t.y - tapped.y) < 40) {
        tapped = null;
        reset();
      } else tapped = t;
    }
    if (pointers.size && gesture) gesture.mode = 'scroll';
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && !pointers.size) armed = false;
  });
  // Two fingers are the model's, not the page's.
  canvas.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1) e.preventDefault();
  }, { passive: false });
  canvas.addEventListener('dblclick', reset);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('blur', () => (armed = false));
  // The wheel scrolls the chat until the model has been clicked.
  canvas.addEventListener('wheel', (e) => {
    if (!armed && !full()) return;
    e.preventDefault();
    zoomBy(Math.exp(e.deltaY * (e.deltaMode ? 0.05 : 0.0015)));
    draw();
  }, { passive: false });
  canvas.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const act = {
      ArrowLeft: () => turnBy(16, 0), ArrowRight: () => turnBy(-16, 0),
      ArrowUp: () => turnBy(0, 16), ArrowDown: () => turnBy(0, -16),
      '+': () => zoomBy(0.85), '=': () => zoomBy(0.85), '-': () => zoomBy(1 / 0.85),
      0: reset, Home: reset,
    }[e.key];
    if (!act) return;
    e.preventDefault();
    act();
    draw();
  });
  $('.m-reset').addEventListener('click', reset);

  // ---- size, visibility, a lost context ----
  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    width = w;
    height = h;
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    lift();
    refit();
    // At once: a resized canvas is empty until drawn.
    cancelAnimationFrame(pending);
    render(performance.now());
  }
  // What the browser test asks about.
  window.model3d = {
    view: () => ({ step, az: view.az, el: view.el, zoom: view.zoom, cut: { ...cut }, hidden: parts.map((_, i) => hidden(i)), at: parts.map((p) => p.group.position.toArray()) }),
    // How far the shown parts reach, as shares of the view.
    reach: () => {
      camera.updateMatrixWorld();
      const pts = outline(now, hidden).map((p) => p.project(camera));
      const x = pts.map((p) => (p.x + 1) / 2), y = pts.map((p) => (1 - p.y) / 2);
      return { left: Math.min(...x), right: Math.max(...x), top: Math.min(...y), bottom: Math.max(...y) };
    },
    project: (x, y, z) => {
      const v = new THREE.Vector3(x, y, z).project(camera);
      return [((v.x + 1) / 2) * width, ((1 - v.y) / 2) * height];
    },
  };
  parts.forEach((p, i) => paintPart(p, states[0].c[i]));
  place();
  resize();
  if (cut.on) {
    cutUi();
    recompile();
  }
  // Enlarged from a card that was looked at: as it was there. The text is read strictly.
  const was = full() ? /^[0-9.,-]{1,600}$/.exec(document.documentElement.dataset.view ?? '')?.[0].split(',') : null;
  if (was?.length === 12) {
    const [at, az, el, zoom, x, y, z, on, axis, above, depth, hid] = was;
    const n = (v, or) => (v !== '' && Number.isFinite(+v) ? +v : or);
    [...hid].forEach((h, i) => { if (i < count && h !== '-') override[i] = h === '1'; });
    Object.assign(view, { az: n(az, view.az), el: Math.max(-89 * DEG, Math.min(89 * DEG, n(el, view.el))), zoom: Math.max(0.12, Math.min(5, n(zoom, 1))) });
    view.pan.set(n(x, 0), n(y, 0), n(z, 0));
    if (states.length > 1) {
      go(Math.round(n(at, 0)));
      tween.time = 0;
      advance(1);
    }
    Object.assign(cut, { on: on === '1', axis: [0, 1, 2].includes(+axis) ? +axis : cut.axis, above: above === '1', at: n(depth, null) });
    legendShows();
    cutUi();
    recompile();
    refit();
    draw();
  }
  const sizes = new ResizeObserver(() => {
    if (stage.clientWidth !== width || stage.clientHeight !== height) resize();
    // The cut's controls can grow on their own (touch sizes, a late font).
    else if (cut.on && (cutbar.offsetHeight !== bar || axes.offsetHeight !== top)) {
      lift();
      refit();
      draw();
    }
  });
  [stage, cutbar, axes].forEach((el) => sizes.observe(el));
  new IntersectionObserver((entries) => {
    onScreen = entries[entries.length - 1].isIntersecting;
    if (!onScreen) pause();
    else if (stale) {
      stale = false;
      draw();
    }
  }).observe(stage);
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => draw());
  canvas.dataset.ready = '';
}

start().catch(() => cannot('This model couldn’t be drawn here.'));
