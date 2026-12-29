// What an agent shows, in the shapes that once went wrong: pages for POST /__mock/draw-chat
// (tests/e2e/shown.mjs and the captures use the same ones). Synthetic content only.
import fs from 'node:fs';

const file = (name) => fs.readFileSync(new URL(`../tests/fixtures/shown/${name}`, import.meta.url)).toString('base64');
export const portrait = () => file('portrait.jpg');
export const landscape = () => file('landscape.png');
export const clip = () => file('clip.webm');
export const sound = () => file('note.ogg');
/** 480 × 270, 8 s, with sound; and a tall one of a phone, 180 × 320, 5 s, without any. */
export const ridge = () => file('ridge.webm');
export const trail = () => file('trail.webm');

const rows = (n, h) => Array.from({ length: n }, (_, i) => `<div style="display:flex;align-items:center;gap:12px;height:${h}px;border-top:1px solid var(--tessera-border)"><b style="width:28px">${i + 1}</b><span style="flex:1">${['Long shelf', 'Side board', 'Back panel', 'Door', 'Corner post', 'Drawer rail'][i % 6]}</span><span style="color:var(--tessera-muted)">${40 + ((i * 37) % 90)} mm</span></div>`).join('');

export const pages = {
  /** About 1,000 px tall at any width. */
  tall: `<div style="padding:4px 0"><p style="margin:0 0 12px">Eight parts, all cut flat, no waste.</p>${rows(20, 46)}</div>`,
  /** About 3,000 px tall, with a line that says it is the end. */
  long: `<div style="padding:4px 0"><p style="margin:0 0 12px">Every part of the shelf, in the order it is cut.</p>${rows(62, 46)}<p id="end" style="margin:12px 0 0">The last line of the list.</p></div>`,
  /** Fixed at 1,000 px, like a page made for a desktop. */
  wide: `<div style="width:1000px;box-sizing:border-box;padding:16px"><h2 style="margin:0 0 14px;font-size:22px">Book shelf parts</h2><div style="display:grid;grid-template-columns:repeat(4,1fr);gap:14px">${['Front', 'Back', 'Left', 'Right'].map((n, i) => `<div style="height:${190 + i * 22}px;border:2px solid var(--tessera-c${i + 1});border-radius:4px;padding:12px;font-size:20px">${n}<br><small>${210 - i * 20} × 160 mm</small></div>`).join('')}</div><p style="font-size:18px">Cut the four sides first. The door goes on last.</p></div>`,
  /** A little too wide for a phone: fixed label and value columns. */
  pan: `<style>.r{display:grid;grid-template-columns:200px 1fr 90px;gap:12px;align-items:center;margin:9px 0}.t{height:16px;border:1px solid var(--tessera-border)}.t i{display:block;height:100%;background:var(--tessera-c1)}</style>${[['Drive A', 76], ['Drive B', 43], ['Drive C', 58], ['Drive D', 91]].map(([n, w]) => `<div class="r"><span>${n} <small>measured</small></span><div class="t"><i style="width:${w}%"></i></div><span>${w * 3} MB/s</span></div>`).join('')}`,
  /** Labels of 9 px. */
  small: `<svg viewBox="0 0 360 210" style="display:block;width:100%" font-family="inherit"><g fill="none" stroke="currentColor" stroke-width="1.2"><rect x="60" y="30" width="240" height="140"/><path d="M60 100H300M180 30V170"/></g><g font-size="9" fill="currentColor" text-anchor="middle"><text x="120" y="68">Upper shelf, oak</text><text x="240" y="68">Glass door, 4 mm</text><text x="120" y="138">Drawer</text><text x="240" y="138">Hinges, right side</text><text x="180" y="190">210 mm</text><text x="40" y="103">160</text></g></svg>`,
  /** Loads, runs, draws nothing. */
  blank: '<div id="app"></div><script>document.querySelector("#app").render()</script>',
  /** A library from the web, which no page of an agent may load. */
  cdn: '<div id="app"></div><script src="https://cdn.example.com/three.min.js"></script><script>new THREE.Scene()</script>',
  parking: `<div style="padding:4px 0"><div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">${['Lot A · 3 min walk', 'Lot B · 6 min walk', 'Garage · covered', 'Lot D · closed today'].map((t, i) => `<div style="height:92px;padding:10px;border:1px solid var(--tessera-border);border-left:6px solid var(--tessera-c${i + 1})">${t}</div>`).join('')}</div></div>`,
  parking2: `<div style="padding:4px 0"><div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">${['Lot A · 3 min walk', 'Lot B · full', 'Garage · covered', 'Lot D · open from 5 PM', 'Street · free after 6 PM', 'Lot F · 9 min walk'].map((t, i) => `<div style="height:92px;padding:10px;border:1px solid var(--tessera-border);border-left:6px solid var(--tessera-c${i + 1})">${t}</div>`).join('')}</div></div>`,
};
export const place = (name) => `\`\`\`visual\n{${name}}\n\`\`\``;
