// A picture of something the app drew itself (a chart, a diagram, key figures), as it looks enlarged: the same
// elements with the app's own styles, which the browser draws once more into an image. Nothing is fetched but the app's
// own font, and a page in a frame is never part of it: what an agent made is saved as the page it is.
import face from "../assets/fonts/hanken-grotesk-latin-wght-normal.woff2?url";
import { boardCapture } from "./boardFrames";
import { blobBase64, fileNameFor } from "./files";
import { base64Blob, isTauri } from "./util";

const SVG = "http://www.w3.org/2000/svg", PAD = 20;

/** Rules as text. Those for some screens only stay if this is one: the picture would ask for its own size. */
const asText = (rules: CSSRuleList): string[] => [...rules].flatMap((r) =>
  r instanceof CSSMediaRule ? (matchMedia(r.conditionText).matches ? asText(r.cssRules) : []) : r instanceof CSSFontFaceRule ? [] : [r.cssText]);

/** The app's styles as text. A picture can load nothing, so the letters it is written in come with it. */
async function styles(): Promise<string> {
  const font = await blobBase64(await (await fetch(face)).blob());
  const rules = [...document.styleSheets].flatMap((s) => {
    try { return asText(s.cssRules); } catch { return []; }
  });
  return [
    `@font-face { font-family: "Hanken Grotesk"; font-weight: 100 900; src: url("data:font/woff2;base64,${font}") format("woff2") }`,
    ...rules,
    "* { animation: none !important; transition: none !important; scrollbar-width: none !important }",
  ].join("\n");
}

/** `drawing` with its name above it, in a page of its own that is just as big as both. */
async function pageOf(drawing: HTMLElement, title: string, said: string) {
  const at = drawing.getBoundingClientRect(), head = title || said ? 44 : 0, root = document.documentElement;
  const whole = document.createElement("div"), copy = drawing.parentElement!.cloneNode(true) as HTMLElement;
  whole.className = "inline-full whole";
  whole.style.cssText = "position: absolute; inset: 0; overflow: hidden; padding: 0";
  if (head) {
    const name = whole.appendChild(document.createElement("div")), strong = name.appendChild(document.createElement("strong")), rest = name.appendChild(document.createElement("span"));
    name.style.cssText = `display: flex; align-items: baseline; gap: 10px; padding: ${PAD - 4}px ${PAD}px 0; white-space: nowrap; overflow: hidden`;
    strong.style.cssText = "font-size: 1.2em; font-weight: 600; overflow: hidden; text-overflow: ellipsis";
    rest.style.color = "var(--muted)";
    strong.textContent = title;
    rest.textContent = said;
  }
  // What was typed, chosen and dragged is no attribute yet.
  const now = drawing.querySelectorAll("input");
  copy.querySelectorAll("input").forEach((field, i) => {
    field.setAttribute("value", now[i].value);
    field.toggleAttribute("checked", now[i].checked);
  });
  Object.assign(copy.style, { position: "absolute", left: `${PAD}px`, top: `${PAD + head}px`, width: `${at.width}px`, minHeight: `${at.height}px`, padding: "0", overflow: "visible", scrollbarGutter: "auto" });
  // What scrolls on the screen (a wide diagram, a long table) is in the picture as a whole, and nothing there can be opened.
  const scrolls = (e: HTMLElement) => [...e.querySelectorAll<HTMLElement>(".answer-plot, .diagram-scroll, .table-wrap")], seen = scrolls(drawing);
  scrolls(copy).forEach((part, i) => Object.assign(part.style, { overflow: "visible", ...(part.matches(".answer-plot") ? { flex: "none", height: `${seen[i].offsetHeight}px` } : { maxHeight: "none" }) }));
  copy.querySelectorAll<HTMLElement>(".answer-data:not([open]) .answer-toggle").forEach((e) => { e.style.visibility = "hidden"; });
  whole.append(copy);
  const room = document.createElement("div");
  room.style.cssText = "position: fixed; inset: 0; overflow: hidden; visibility: hidden";
  room.append(whole);
  document.body.append(room);
  const width = Math.ceil(Math.max(at.width, copy.scrollWidth)) + 2 * PAD, height = copy.scrollHeight + 2 * PAD + head;
  room.remove();

  const page = document.createElementNS(SVG, "svg"), css = document.createElementNS(SVG, "style"), inside = document.createElementNS(SVG, "foreignObject"), body = document.createElement("body");
  // What the styles go by stands on the page's root: the theme, touch, the text's size, the accent.
  for (const a of root.attributes) if (a.name !== "lang" && a.name !== "dir") page.setAttribute(a.name, a.value);
  page.setAttribute("width", `${width}`);
  page.setAttribute("height", `${height}`);
  page.style.fontSize = getComputedStyle(root).fontSize;
  css.textContent = await styles();
  inside.setAttribute("width", "100%");
  inside.setAttribute("height", "100%");
  body.append(whole);
  inside.append(body);
  page.append(css, inside);
  return { width, height, url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(page))}` };
}

async function draw(drawing: HTMLElement, title: string, said: string): Promise<Blob | null> {
  const { width, height, url } = await pageOf(drawing, title, said);
  const image = new Image(), canvas = document.createElement("canvas");
  image.src = url;
  await image.decode();
  const scale = Math.min(Math.max(2, devicePixelRatio), 8000 / Math.max(width, height));
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((done) => canvas.toBlob(done, "image/png"));
}

/** What the app's own window shows of it (an engine that doesn't let such an image out of a canvas). */
async function photograph(drawing: HTMLElement): Promise<Blob | null> {
  const r = drawing.parentElement!.getBoundingClientRect();
  const shot = isTauri ? await boardCapture({ x: r.x, y: r.y, width: r.width, height: r.height, viewportWidth: innerWidth, viewportHeight: innerHeight }) : null;
  return shot && base64Blob(shot.data, shot.mime);
}

/** The picture as a file, named after the drawing. */
export async function pictureOf(drawing: HTMLElement, title: string, said: string): Promise<File> {
  const blob = (await draw(drawing, title, said).catch(() => null)) ?? (await photograph(drawing).catch(() => null));
  if (!blob) throw new Error("This device can't make a picture of it");
  return new File([blob], fileNameFor(title, blob.type === "image/jpeg" ? "jpg" : "png", "Chart"), { type: blob.type });
}
