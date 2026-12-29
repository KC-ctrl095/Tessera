// An answer for places outside the app: its text as it is read, without the marks it is written with, and the
// same as a document, with its headings, lists and tables.
import { renderMarkdownFragment } from "./markdown";

/** Draws a figure's data into `el`. False: it can't be drawn. */
export type DrawFigure = (el: HTMLElement, kind: string, src: string) => boolean;

export function asRead(markdown: string, draw?: DrawFigure): { text: string; html: string } {
  const doc = document.createElement("div");
  doc.append(renderMarkdownFragment(markdown));
  for (const code of doc.querySelectorAll('pre > code[class^="language-"]')) {
    const kind = /^language-(card|chart|diagram|calc|status|visual)$/.exec(code.className)?.[1];
    if (kind) code.parentElement!.replaceWith(...figure(kind, code.textContent!, draw));
  }
  for (const el of doc.querySelectorAll("*")) for (const name of ["class", "target", "rel"]) el.removeAttribute(name);
  return { text: blocks(doc).join("\n\n"), html: doc.innerHTML };
}

/** What a figure says: its title and its values. A drawing has no text of its own. */
function figure(kind: string, src: string, draw?: DrawFigure): Node[] {
  const el = document.createElement("div");
  if (kind === "visual" || !draw?.(el, kind, src)) return [];
  const table = el.querySelector("table"), title = el.querySelector(".answer-chart-title strong");
  for (const x of el.querySelectorAll("svg, button, summary, [role=progressbar]")) x.remove();
  if (!table) return [el];
  const name = document.createElement("p");
  name.append(...(title?.childNodes ?? []));
  return [name, table];
}

const BLOCK = /^(P|H[1-6]|BLOCKQUOTE|DIV|DETAILS|SUMMARY|HR)$/;

/** Paragraphs, lists and tables of `el`, each as it is read. */
function blocks(el: Element): string[] {
  const out: string[] = [];
  let run = "";
  const add = (text: string) => { if (text) out.push(text); };
  const flush = () => { add(run.replace(/ *\n */g, "\n").trim()); run = ""; };
  for (const n of el.childNodes) {
    const tag = n.nodeName;
    if (!BLOCK.test(tag) && !/^(UL|OL|TABLE|PRE)$/.test(tag)) { run += words(n); continue; }
    flush();
    if (tag === "PRE") add(n.textContent!.replace(/\n$/, ""));
    else if (tag === "TABLE") add([...(n as HTMLTableElement).rows].map(r => [...r.cells].map(c => words(c).trim()).join("\t")).join("\n"));
    else if (tag === "UL" || tag === "OL") add([...(n as Element).children].map((item, i) => {
      const text = blocks(item).join("\n"), mark = tag === "OL" ? `${i + 1}. ` : /^[☐☑]/.test(text) ? "" : "• ";
      return mark + text.replace(/\n/g, "\n" + " ".repeat(mark.length));
    }).join("\n"));
    else out.push(...blocks(n as Element));
  }
  flush();
  return out;
}

/** The words of one line. A link keeps its address, or it would be lost where only text arrives. */
function words(n: Node): string {
  if (n.nodeType === Node.TEXT_NODE) return n.textContent!.replace(/\s+/g, " ");
  if (n.nodeName === "BR") return "\n";
  const text = [...n.childNodes].map(words).join("");
  const to = n.nodeName === "A" ? (n as Element).getAttribute("href")?.replace(/^mailto:/, "") : undefined;
  return !to || to.startsWith("#") || text.includes(to.replace(/^https?:\/\/|\/$/g, "")) ? text : `${text} (${to})`;
}
