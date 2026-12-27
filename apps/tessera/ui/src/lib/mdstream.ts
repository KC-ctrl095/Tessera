// Markdown for replies that are still being written (components/chat/Markdown.tsx).
//
// A streamed reply only ever grows at its end, so its blocks settle one by
// one: once a block is followed by another, appending text can't change it.
// Settled blocks are rendered once (code highlighted, as in a finished reply)
// and never touched again; only the block being written, the tail, is redone,
// and only from its own source. The cost of a frame follows the size of that
// tail, not of the reply, and a long reply streams as smoothly as a short one.
//
// The tail itself is cheap too: an open code fence grows by appending to its
// text node; a list or table re-renders only its last item or row. Text being
// written gets its unfinished **bold**, `code` and [links]( closed for display,
// so markup never flashes as raw characters. A selection inside the tail is
// carried over each time it is redone.
//
// When the reply is complete, the tail is rendered as final and the DOM is the
// same as rendering the whole text at once (the committed message adopts it,
// see `park` / `adopt`, so nothing is rendered twice and nothing jumps).
import { motionMs, move } from "./motion";
import type { Token, Tokens } from "marked";
import { enhance, highlightInSteps, lexBlocks, lexInline, lexMarkdown, renderInline, renderMarkdownFragment, renderTokens, select, selected } from "./markdown";
import { onDemand } from "./onDemand";
import { reducedMotion } from "./util";
import { capFor, closedHeight, knownHeight } from "./frameMemory";
import type { Placement } from "./visuals";

export const placedPart = onDemand(() => import("../components/board/InlineVisual"));
/** A figure whose part hasn't come this long after its slot was shown gets its plain block in its frame. */
const PART_DEADLINE_MS = 5000;
/** A placed figure's body when nothing is remembered for it (lib/visualFrame.ts DEFAULT_HEIGHT). */
const PLACED_FRAME = 280;

/** The board a `visual` fence names: an id, bare or quoted, or in an `id` field. Never a URL or markup. */
export function boardId(text: string) {
  if (text.length > 256) return;
  const hit = /^["'`]?(wb_[a-z0-9]+)["'`]?$|^\{[^<>]*"id"\s*:\s*"(wb_[a-z0-9]+)"[^<>]*\}$/.exec(text.trim());
  return hit?.[1] ?? hit?.[2];
}
const answerPart = onDemand(() => import("../components/chat/AnswerVisual"));
/** Fetched once the app has settled. A table that is written before that only has columns that shift. */
export const columnsPart = onDemand(() => import("./tableColumns"));
const visualKind = (t: Token) => t.type === "code" && !(t as Tokens.Code).codeBlockStyle && /^(card|chart|diagram|calc|status|visual)$/.test((t as Tokens.Code).lang?.trim() ?? "") ? (t as Tokens.Code).lang!.trim() : null;

export const hasVisualFence = (text: string) => /(?:```|~~~)[ \t]*visual[ \t]*[\r\n]/.test(text);

export function isVisualFence(t: Token, final: boolean) {
  return visualKind(t) === "visual" && closedFence(t, final);
}

function visualSlot(kind: string) {
  const el = document.createElement("div");
  // Cards reserve their own rows; only charts use the fixed-height shell in markdown.css.
  el.className = `answer-visual answer-${kind === "card" ? "cards" : kind}`;
  el.setAttribute("aria-busy", "true");
  return el;
}

export interface Tail {
  /** Where the tail block starts in the source. */
  start: number;
  kind: "code" | "list" | "table" | "para" | "block";
  /** Its top-level nodes in the root, in order. */
  nodes: Node[];
  /** code: the language, the text node that grows and the code it shows (without the final line break). */
  lang?: string;
  text?: Text;
  code?: string;
  /** list/table: what must not change for the incremental path, the item/row box, and its last item/row. */
  sig?: string;
  box?: HTMLElement;
  last?: HTMLElement;
  /** list/table: items/rows kept as they are (all but the last). */
  kept?: number;
  /** table: how wide its columns are by now, in a page so wide. */
  cols?: number[];
  wide?: number;
  /** para: how much of its text is rendered for good, and the nodes after that (redone every time). */
  fixed?: number;
  fixedSrc?: string;
  /** para: the length of the kept part's rendered text. */
  fixedText?: number;
  /** para: its text when that is all of its source (so words can be added without lexing). */
  ptext?: string;
  live?: Node[];
  /** Where plain words go on: only when all of its source shows. */
  edge?: Edge;
}

/** The last text of the block being written. Words that fade in stand in a span of their own. */
export interface Edge {
  text: Text;
  span?: HTMLElement;
  anim?: Animation;
  /** Nothing fades in there: code. */
  still?: boolean;
}

export class StreamRenderer {
  root: HTMLElement;
  /** The text rendered so far. */
  src = "";
  /** Everything is rendered as final (the text is complete). */
  complete = false;
  /** It was ever updated as a stream (only those are handed over on unmount). */
  streamed = false;
  /** Where the settled blocks end: everything before is rendered for good. */
  private done = 0;
  private tail: Tail | null = null;
  /** Reference-style link definitions were seen: the final render resolves them across blocks. */
  private defs = false;
  private fade = new Fade();

  private placed = new Map<HTMLElement, { body: string; at?: number; token?: Token; dispose?: () => void }>();
  private visualNumber = 0;
  placement?: Placement;

  constructor(root: HTMLElement, readonly answer = false) {
    this.root = root;
  }

  /** Show `text`; `final` once it is complete. */
  update(text: string, final: boolean) {
    if (text.includes("\r")) text = text.replace(/\r\n?/g, "\n");
    if (text === this.src && final === this.complete) return;
    if (this.complete || !text.startsWith(this.src)) this.reset();
    // Nothing shown yet and the text is complete (a finished reply): one pass.
    if (final && !this.src) {
      this.renderAll(text);
      return this.mountVisuals();
    }
    if (!final) this.streamed = true;
    this.step(text, final);
    this.src = text;
    this.complete = final;
    // Link definitions apply to the whole text: render it whole, once.
    if (final && this.defs) this.renderAll(text);
    this.mountVisuals();
  }

  /** A frame belongs to its chat and its mounted row, not the text-only park cache. */
  disposeVisuals() {
    if (!this.placed.size) return false;
    for (const slot of this.placed.values()) slot.dispose?.();
    this.placed.clear();
    return true;
  }

  private mountVisuals() {
    if (!this.placed.size) return;
    for (const [el, slot] of this.placed) {
      if (!this.root.contains(el)) {
        slot.dispose?.();
        this.placed.delete(el);
        continue;
      }
      if (slot.dispose) continue;
      const placement = this.placement!;
      const id = boardId(slot.body);
      let drawn = false;
      const draw = (part: ReturnType<typeof placedPart.get>, late = false) => {
        if (drawn || this.placed.get(el) !== slot) return;
        if (!part) {
          // An id says nothing to a reader: the frame stays and says how it stands. On a slow line the part may still come.
          if (id) { if (!late || !el.dataset.say) el.dataset.say = late ? "Still loading" : "This drawing couldn't load"; }
          else if (el.classList.contains("waiting")) {
            el.classList.remove("waiting");
            el.replaceChildren(...fallback());
          }
          return;
        }
        drawn = true;
        // A slot shown empty keeps the frame it was shown with: what comes fills it.
        if (el.classList.contains("waiting")) {
          const h = el.getBoundingClientRect().height;
          if (h) el.style.height = `${h}px`;
        }
        // (Its words may stand there already: the drawing takes their place.)
        el.replaceChildren();
        slot.dispose = part.mountPlacedVisual(el, placement, slot.body, slot.at, fallback);
      };
      const fallback = () => slot.token ? blockNodes([slot.token]) : [];
      const part = placedPart.get();
      if (part) draw(part);
      else {
        // Shown before its part comes, the slot holds the figure's frame (markdown.css):
        // its board's height at about this width when last seen, else the default.
        // Nothing after it waits for the part.
        const known = id ? knownHeight(id, this.root.clientWidth) : undefined;
        const chat = this.root.closest<HTMLElement>(".transcript");
        el.style.setProperty("--frame", `${closedHeight(known ?? PLACED_FRAME, capFor(chat?.clientHeight || innerHeight))}px`);
        el.classList.add("waiting");
        slot.dispose = () => {};
        void placedPart.load().then((m) => draw(m));
        setTimeout(() => draw(null, true), PART_DEADLINE_MS);
      }
    }
  }

  private boardSlot(body: string, token?: Token) {
    const el = document.createElement("div");
    el.className = "answer-placed";
    this.placed.set(el, { body, token, at: token ? this.visualNumber++ : undefined });
    return el;
  }

  /** Move what is shown to another (empty) root. */
  moveTo(root: HTMLElement) {
    if (root === this.root) return;
    root.replaceChildren(...Array.from(this.root.childNodes));
    this.root = root;
  }

  private reset() {
    this.visualNumber = 0;
    this.root.replaceChildren();
    this.src = "";
    this.done = 0;
    this.tail = null;
    this.defs = false;
    this.complete = false;
  }

  /** The whole text in one pass (a finished reply), keeping a selection inside it. */
  private renderAll(text: string) {
    const keep = saveSelection(Array.from(this.root.childNodes));
    this.visualNumber = 0;
    this.root.replaceChildren(this.answer ? this.renderBlocks(lexMarkdown(text)) : renderMarkdownFragment(text));
    // Saved history needs the same bounded highlighting work as a settled stream.
    // Mounting a page of old replies must not colour every code block in one task.
    enhance(this.root, false, this.answer);
    highlightInSteps(Array.from(this.root.querySelectorAll<HTMLElement>(".code-block code")));
    if (keep) restoreSelection(keep, Array.from(this.root.childNodes));
    this.src = text;
    this.done = text.length;
    this.tail = null;
    this.complete = true;
  }

  private renderBlocks(blocks: Token[]): DocumentFragment {
    const out = document.createDocumentFragment();
    let from = 0;
    for (let i = 0; i < blocks.length; i++) {
      const t = blocks[i];
      const kind = visualKind(t);
      if (!kind) continue;
      const code = t as Tokens.Code;
      if (!closedFence(t, true) || (kind === "visual" ? !this.placement : code.text.length > 16_384)) continue;
      if (i > from) out.append(renderTokens(blocks.slice(from, i)));
      from = i + 1;
      if (kind === "visual") {
        out.append(this.boardSlot(code.text, t));
        continue;
      }
      const slot = visualSlot(kind);
      out.append(slot);
      let words: ChildNode[] = [];
      const draw = (m: ReturnType<typeof answerPart.get>) => {
        if (words.length) {
          // On a slow line it comes after its words were shown instead: the drawing takes their place.
          if (!m || !words[0].parentNode) return;
          words[0].before(slot);
          for (const n of words) n.remove();
          words = [];
        }
        if (!slot.parentNode || !slot.hasAttribute("aria-busy")) return;
        if (m?.drawVisual(slot, kind, code.text)) slot.removeAttribute("aria-busy");
        else slot.replaceWith(...(words = blockNodes([t]) as ChildNode[]));
      };
      const loaded = answerPart.get();
      if (loaded) draw(loaded);
      else {
        // Reserve space only until the native drawing or plain block is ready.
        slot.classList.add("waiting");
        void answerPart.load().then(draw);
        setTimeout(() => draw(null), PART_DEADLINE_MS);
      }
    }
    if (from < blocks.length) out.append(renderTokens(from ? blocks.slice(from) : blocks));
    return out;
  }

  private step(text: string, final: boolean) {
    const tail = this.tail, add = text.slice(this.src.length);
    if (!final && tail && !add.includes("\n")) {
      const line = this.src.slice(this.src.lastIndexOf("\n") + 1);
      if (this.words(tail, line, add)) return;
      // Words added to a paragraph's current line (no line break): its block structure can't change, so
      // there is nothing to lex but the words. Only for a line that already has letters or digits and doesn't
      // start with "<" or "|": those can't turn into a heading underline, a rule, a table row or an HTML block.
      if (tail.ptext !== undefined && line.length >= 4 && /[\p{L}\p{N}]/u.test(line) && !/^\s*[<|]/.test(line))
        return this.paraTail({ type: "paragraph", raw: tail.ptext + add, text: tail.ptext + add, tokens: [] }, tail.start, tail);
    }
    // Block boundaries only (inline content is lexed for what gets rendered, below).
    const toks = lexBlocks(text.slice(this.done));
    if (Object.keys(toks.links).length) this.defs = true;
    let last = toks.length - 1;
    while (last >= 0 && toks[last].type === "space") last--;
    // Blocks [0, settled) can't change any more: all of them once the text is complete.
    let settled = final ? toks.length : Math.max(0, last);
    if (!final && last >= 0 && closedFence(toks[last])) settled = last + 1;
    let at = this.done;
    const starts = toks.map((t) => ((at += t.raw.length), at - t.raw.length));
    if (settled > 0) {
      const end = settled < toks.length ? starts[settled] : at;
      const blocks = lexMarkdown(text.slice(starts[0], end)).filter((t) => t.type !== "space");
      if (blocks.length) this.settle(blocks, starts[0]);
      this.done = end;
    }
    if (!final && last >= settled) this.renderTail(toks[last], starts[last]);
    else if (this.tail) this.dropTail();
  }

  /** Render blocks that are done (one pass for all of them) in place of the tail, if it was one of them. */
  private settle(blocks: Token[], start: number) {
    const old = this.tail;
    const codes: HTMLElement[] = [];
    // A code fence that was being written is already what it will be: keep it (with its final
    // text) rather than render it again; it only lacks its colours.
    const first = blocks[0] as Tokens.Code;
    if (old && old.start === start && old.kind === "code" && old.text?.isConnected && first.type === "code" && (first.lang ?? "") === old.lang) {
      // The rest of its text goes in, nothing is replaced: a selection in it keeps its place.
      const code = old.text.parentElement;
      grow(old, first.text);
      if (code) {
        // (Where texts are joined WebKit lets go of what is marked in them.)
        const keep = saveSelection([code]);
        code.normalize();
        if (keep) restoreSelection(keep, [code]);
        codes.push(code);
      }
      this.tail = null;
      blocks = blocks.slice(1);
    }
    if (blocks.length) {
      const box = document.createElement("div");
      box.append(this.answer ? this.renderBlocks(blocks) : renderTokens(blocks));
      enhance(box, false, this.answer);
      codes.push(...box.querySelectorAll<HTMLElement>(".code-block code"));
      const nodes = Array.from(box.childNodes);
      const tail = this.tail;
      if (tail && tail.start === start) {
        swap(this.root, tail.nodes, nodes);
        this.tail = null;
      } else {
        if (tail) this.dropTail();
        this.root.append(...nodes);
      }
    }
    // Colours come in idle moments, off the frame that is drawing the stream (a big block over a few frames).
    if (codes.length) highlightInSteps(codes);
  }

  private dropTail() {
    for (const n of this.tail?.nodes ?? []) n.parentNode?.removeChild(n);
    this.tail = null;
  }

  /** The block being written (`t` has its block structure only; inline content is lexed here, as needed). */
  private renderTail(t: Token, start: number) {
    const same = this.tail && this.tail.start === start ? this.tail : null;
    if (t.type === "code" && !(t as Tokens.Code).codeBlockStyle) return this.codeTail(t as Tokens.Code, start, same);
    if (t.type === "paragraph") {
      const { raw, text } = t as Tokens.Paragraph, head = TABLE_HEAD.exec(text);
      if (!head) return this.paraTail(t as Tokens.Paragraph, start, same);
      if (head.index) return this.paraTail({ type: "paragraph", raw, text: text.slice(0, head.index), tokens: [] }, start, same);
      if (this.tail) this.dropTail();
      return;
    }
    if (t.type === "list") return this.listTail(t as Tokens.List, start, same);
    if (t.type === "table") return this.tableTail(t as Tokens.Table, start, same);
    const raw = t.type === "heading" || t.type === "blockquote" ? closeTail(t.raw) : t.raw;
    const nodes = blockNodes(lexMarkdown(raw).filter((x) => x.type !== "space"));
    // Faded before it goes in, so a selection is restored over the final nodes.
    const el = nodes.find((n): n is HTMLElement => n instanceof HTMLElement);
    this.place({ start, kind: "block", nodes, edge: this.edge(t.raw, el, `${start}`) });
  }

  /** What just came fades in at the end of `el`, all that shows of `raw`. */
  private edge(raw: string, el: HTMLElement | undefined, key: string, before = 0) {
    const edge = el && this.fade.apply(el, key, before);
    return HIDES.test(raw) ? undefined : edge;
  }

  /** Put a new rendering of the tail in place of the old one. */
  private place(tail: Tail) {
    if (this.tail) swap(this.root, this.tail.nodes, tail.nodes);
    else this.root.append(...tail.nodes);
    this.tail = tail;
  }

  /**
   * Plain words go on in the last text of the block being written: nothing is lexed, cleaned or replaced, and
   * the picture is the same. Not when they could change how something reads: a line that has no letter yet
   * (it may become a list), markup, or a word that is or becomes a link.
   */
  private words(tail: Tail, line: string, add: string): boolean {
    const { edge } = tail;
    if (!edge?.text.isConnected || !/\p{L}/u.test(line.replace(MARKS, ""))) return false;
    // A long paragraph gets its next part for good.
    if (tail.kind === "para" && tail.ptext!.length + add.length - tail.fixed! > FIX_AFTER + FIX_LAG) return false;
    let at = line.length;
    while (at && line[at - 1] === " ") at--;
    while (at && line[at - 1] !== " ") at--;
    // (A space at the end shows in a paragraph only.)
    const para = tail.kind === "para", all = line.slice(at), word = para ? all : all.trimEnd();
    if (!word.trim() || MARKUP.test(all + add)) return false;
    let had = edge.text.data;
    for (let n: Node | null = edge.text; had.length < word.length && (n = prevNode(n, this.root)); ) had = (n.textContent ?? "") + had;
    if (!had.endsWith(word)) return false;
    if (saveSelection(tail.nodes)) return false;
    const more = para ? add : (all.slice(word.length) + add).trimEnd();
    if (more && !this.fade.go(edge, more, tail)) return false;
    if (tail.ptext !== undefined) tail.ptext += add;
    if (tail.kind === "table") columnsPart.get()?.grown(tail, [edge.text.parentElement!.closest<HTMLTableCellElement>("td, th")!]);
    return true;
  }

  /**
   * A paragraph: its text up to a point where nothing is left open (no
   * unclosed emphasis, code span or link) is rendered once and kept; only the
   * rest is redone. One very long paragraph (a long string of text) costs per
   * frame what its last few hundred characters do.
   */
  private paraTail(t: Tokens.Paragraph, start: number, same: Tail | null) {
    const text = t.text;
    let tail = same?.kind === "para" && same.box?.isConnected && text.startsWith(same.fixedSrc!) ? same : null;
    // The fast path in `step` needs the text to be the whole source (no line break at its end).
    if (!tail) {
      const p = document.createElement("p");
      tail = { start, kind: "para", nodes: [p, document.createTextNode("\n")], box: p, fixed: 0, fixedSrc: "", live: [] };
      this.place(tail);
    }
    const box = tail.box!;
    // The paragraph's text is the same up to the new end, so a selection in it maps back by offset.
    const keep = saveSelection([box]);
    // Keep more of it for good, a segment at a time, once enough has arrived after a safe point.
    if (text.length - tail.fixed! > FIX_AFTER + FIX_LAG) {
      let s = text.lastIndexOf(" ", text.length - FIX_LAG) + 1;
      const min = tail.fixed! + FIX_AFTER / 2;
      if (!(s > min && /\S/.test(text[s - 2] ?? "") && /\S/.test(text[s] ?? ""))) {
        s = text.length - FIX_LAG;
        if (text.charCodeAt(s) >= 0xdc00 && text.charCodeAt(s) <= 0xdfff) s--;
        // Settle an unbroken run of CJK prose, not a possible URL or entity.
        if (!/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}、。！？「」『』，；：]+$/u.test(text.slice(tail.fixed, s + (text.codePointAt(s)! > 0xffff ? 2 : 1)))) s = 0;
      }
      if (s > min) {
        const seg = text.slice(tail.fixed, s);
        const toks = lexInline(seg);
        if (closedInline(seg, toks)) {
          const frag = renderInline(toks);
          tail.fixedText = (tail.fixedText ?? 0) + (frag.textContent?.length ?? 0);
          box.insertBefore(frag, tail.live![0]?.parentNode === box ? tail.live![0] : null);
          tail.fixed = s;
          tail.fixedSrc = text.slice(0, s);
        }
      }
    }
    const rest = text.slice(tail.fixed);
    const nl = rest.lastIndexOf("\n");
    const live = document.createElement("span");
    live.append(renderInline(lexInline(rest.slice(0, nl + 1) + closeLine(rest.slice(nl + 1)))));
    tail.edge = this.edge(rest, live, `${start}`, tail.fixedText);
    const nodes = Array.from(live.childNodes);
    const at = tail.live!.find((n) => n.parentNode === box) ?? null;
    for (const n of nodes) box.insertBefore(n, at);
    for (const n of tail.live!) n.parentNode?.removeChild(n);
    tail.live = nodes;
    tail.ptext = t.raw === text ? text : undefined;
    if (tail.ptext === undefined) tail.edge = undefined;
    if (keep) restoreSelection(keep, [box]);
  }

  /** An open code fence: plain text that grows; highlighted once it closes. */
  private codeTail(t: Tokens.Code, start: number, same: Tail | null) {
    // The fence's first line (and its language) isn't complete yet: show nothing until it is.
    if (!t.raw.includes("\n")) {
      if (this.tail) this.dropTail();
      return;
    }
    const kind = this.answer && visualKind(t);
    if (kind === "visual" && this.placement) {
      // A split closing line still belongs to the fence, not the id being held.
      const body = t.text.slice(0, 257).replace(/\n {0,3}(?:`+|~+)?[ \t]*$/, "").trimEnd();
      if (same?.lang === kind && same.code === body) return;
      this.place({ start, kind: "block", lang: kind, nodes: [this.boardSlot(body)], code: body });
      return;
    }
    if (kind && kind !== "visual") {
      let live = same;
      if (live?.lang !== kind) {
        const slot = visualSlot(kind);
        this.place(live = { start, kind: "block", lang: kind, nodes: [slot], box: slot });
        // Fetch while the body is coming in; a closing fence can draw in the same frame.
        const pending = live;
        void answerPart.load().then((part) => {
          if (this.tail === pending) part?.reserveShape(slot, kind, pending.code ?? "");
        });
      }
      live.code = t.text;
      answerPart.get()?.reserveShape(live.box!, kind, t.text);
      return;
    }
    const lang = t.lang ?? "";
    if (same?.kind === "code" && same.lang === lang && same.text && same.text.isConnected) return grow(same, t.text);
    const nodes = blockNodes([t]);
    const el = nodes.find((n): n is HTMLElement => n instanceof HTMLElement)?.querySelector("code");
    if (!el) return this.place({ start, kind: "block", nodes });
    const text = el.firstChild instanceof Text ? el.firstChild : el.appendChild(document.createTextNode(""));
    this.place({ start, kind: "code", nodes, lang, text, code: t.text.replace(/\n$/, "") });
  }

  /** A list: items before the last are kept; only the last one is redone (and lexed). */
  private listTail(t: Tokens.List, start: number, same: Tail | null) {
    const sig = `${t.ordered}|${t.start}|${t.loose}`;
    const n = t.items.length;
    // Items of a tight list lex the same on their own; a loose one is lexed whole.
    if (!t.loose && same?.kind === "list" && same.sig === sig && same.box && same.last && n >= same.kept! + 1) {
      const fresh: HTMLElement[] = [];
      for (let i = same.kept!; i < n; i++) {
        const raw = i === n - 1 ? closeTail(t.items[i].raw) : t.items[i].raw;
        const one = lexMarkdown(raw).filter((x) => x.type !== "space");
        const item = one.length === 1 && one[0].type === "list" ? (one[0] as Tokens.List).items : [];
        const li = item.length === 1 ? blockNodes([{ ...t, items: item }])[0]?.firstChild?.nextSibling : null;
        if (!(li instanceof HTMLElement)) return this.wholeList(t, start, sig);
        fresh.push(li);
      }
      same.edge = this.edge(t.items[n - 1].raw, fresh[fresh.length - 1], `${start}:${n}`);
      swap(same.box, [same.last], [fresh[0]]);
      for (const li of fresh.slice(1)) same.box.append(li, "\n");
      same.last = fresh[fresh.length - 1];
      same.kept = n - 1;
      return;
    }
    this.wholeList(t, start, sig);
  }

  private wholeList(block: Tokens.List, start: number, sig: string) {
    const t = (lexMarkdown(closeTail(block.raw)).find((x) => x.type === "list") as Tokens.List | undefined) ?? block;
    const nodes = blockNodes([t]);
    const box = nodes.find((x): x is HTMLElement => x instanceof HTMLElement);
    const last = box?.lastElementChild instanceof HTMLElement ? box.lastElementChild : undefined;
    this.place({ start, kind: "list", nodes, sig, box, last, kept: t.items.length - 1, edge: this.edge(block.raw, last, `${start}:${t.items.length}`) });
  }

  /** A table: rows before the last are kept; only the last one is redone (lexed under the header). */
  private tableTail(t: Tokens.Table, start: number, same: Tail | null) {
    const sig = JSON.stringify([t.header.map((c) => c.text), t.align]);
    const n = t.rows.length;
    const lines = t.raw.replace(/\n+$/, "").split("\n");
    if (same?.kind === "table" && same.sig === sig && same.box && same.last && n >= same.kept! + 1 && lines.length === n + 2) {
      const head = lines[0] + "\n" + lines[1] + "\n";
      // One flush may finish many rows. Lex and sanitize their shared header only once.
      lines[n + 1] = closeTail(lines[n + 1]);
      const suffix = lexMarkdown(head + lines.slice(same.kept! + 2).join("\n")).filter(x => x.type !== "space");
      const count = n - same.kept!;
      if (suffix.length !== 1 || suffix[0].type !== "table" || (suffix[0] as Tokens.Table).rows.length !== count)
        return this.wholeTable(t, start, sig);
      const wrap = blockNodes(suffix)[0];
      const fresh = wrap instanceof HTMLElement ? Array.from(wrap.querySelectorAll<HTMLTableRowElement>("tbody > tr")) : [];
      if (fresh.length !== count) return this.wholeTable(t, start, sig);
      const edge = this.edge(lines[n + 1], fresh[fresh.length - 1], `${start}:${n}`);
      same.edge = cellsShow(t, lines[n + 1]) ? edge : undefined;
      swap(same.box, [same.last], [fresh[0]]);
      for (const tr of fresh.slice(1)) same.box.append(tr, "\n");
      same.last = fresh[fresh.length - 1];
      same.kept = n - 1;
      columnsPart.get()?.grown(same, fresh.flatMap((tr) => [...tr.cells]));
      return;
    }
    this.wholeTable(t, start, sig);
  }

  private wholeTable(block: Tokens.Table, start: number, sig: string) {
    const t = (lexMarkdown(closeTail(block.raw)).find((x) => x.type === "table") as Tokens.Table | undefined) ?? block;
    const nodes = blockNodes([t]);
    const wrap = nodes.find((x): x is HTMLElement => x instanceof HTMLElement);
    const box = wrap?.querySelector("tbody") ?? undefined;
    const last = box?.lastElementChild instanceof HTMLElement ? box.lastElementChild : undefined;
    if (last) this.fade.apply(last, `${start}:${t.rows.length}`);
    const { cols, wide } = this.tail?.start === start ? this.tail : {} as Partial<Tail>;
    this.place({ start, kind: "table", nodes, sig, box, last, kept: t.rows.length - 1, cols, wide });
    columnsPart.get()?.columns(nodes, this.tail!);
  }
}

/** What may be the head of a table, with the line under it begun or not: it shows once that is there, as a table. */
const TABLE_HEAD = /(?:^|\n)[ \t]*\|[^\n]*(?:\n[ \t|:-]*)?$/;

/** What makes words more than words: markup, an entity, a cell's end, or a link that Markdown finds by itself. */
const MARKUP = /[\\`*_~[\]()<>&@|#\x00-\x1f]|:\/\/|www\./i;
/** What a line begins with before its words: a quote's, a list item's, a task's or a heading's marks. */
const MARKS = /^(?:[ \t>|]|[-*+][ \t]|\d{1,9}[.)][ \t]|\[[ xX]\][ \t]|#{1,6}[ \t])*/;
/** Behind these words may not show at all: an HTML tag, a link's address given on its own, a table within a list or a quote. */
const HIDES = /<|\]:|^[ \t>]*\|?[ \t]*:?-+:?[ \t]*\|/m;
/** Whether the last cell of a table's `row` has a column. (What is beyond them doesn't show.) */
const cellsShow = (t: Tokens.Table, row: string) => row.replace(/^ *\|/, "").split("|").length <= t.header.length;

/** A paragraph keeps a segment for good once this much follows its last kept point… */
const FIX_AFTER = 800;
/** …leaving at least this much of its end to be redone (where markup may still be open). */
const FIX_LAG = 300;

/**
 * Whether a segment of a paragraph (ending in a space) has nothing left open
 * that later text could close: every emphasis, code span and link in it is
 * complete, and what is left as plain text can't start one.
 */
function closedInline(seg: string, toks: Token[]): boolean {
  let at = 0;
  for (const t of toks) {
    const from = at;
    at += t.raw.length;
    if (t.type === "html") return false;
    if (t.type !== "text") continue;
    for (let i = from; i < at; i++) {
      const c = seg[i];
      if (c === "`" || c === "[" || c === "]" || c === "<") return false;
      if (c !== "*" && c !== "_" && c !== "~") continue;
      // A delimiter can open or close only next to non-space; `_` between letters is just a letter.
      const prev = seg[i - 1] ?? " ";
      let j = i;
      while (seg[j] === c) j++;
      const next = seg[j] ?? " ";
      const blankAround = /\s/.test(prev) && /\s/.test(next);
      const intraword = c === "_" && /[\p{L}\p{N}]/u.test(prev) && /[\p{L}\p{N}]/u.test(next);
      if (!blankAround && !intraword) return false;
      i = j - 1;
    }
  }
  return at === seg.length;
}

/**
 * A code block's last text node, from the code it shows (`tail.code`, without the
 * line break the renderer adds at the end) to `text`: what was added goes in
 * before that line break, so nothing already there moves.
 */
function grow(tail: Tail, text: string) {
  const body = text.replace(/\n$/, ""), old = tail.code ?? "";
  let last = tail.text!;
  if (!old || !body.startsWith(old)) {
    last.parentElement?.replaceChildren(last);
    last.data = body ? body + "\n" : "";
  } else if (body.length > old.length) {
    let add = body.slice(old.length);
    // The next line of a long one begins another text (see LONG): the line break at the end of the first is the one between them.
    const line = last.data.length > LONG ? add.indexOf("\n") : -1;
    if (line >= 0 && line < add.length - 1) {
      const next = document.createTextNode("\n");
      last.insertData(last.data.length - 1, add.slice(0, line));
      last.after(next);
      last = tail.text = next;
      add = add.slice(line + 1);
    }
    last.insertData(last.data.length - 1, add);
  }
  tail.code = body;
}

/** Rendered blocks with their code-block and table chrome (not highlighted: they're still being written). */
function blockNodes(tokens: Token[]): Node[] {
  const box = document.createElement("div");
  box.append(renderTokens(tokens));
  enhance(box, false);
  return Array.from(box.childNodes);
}

/** A fenced code block whose closing fence (and the line break after it) has arrived. */
function closedFence(t: Token, eof = false): boolean {
  if (t.type !== "code" || (t as Tokens.Code).codeBlockStyle) return false;
  const m = /^ {0,3}(`{3,}|~{3,})/.exec(t.raw);
  if (!m) return false;
  const close = new RegExp(`\\n {0,3}${m[1][0] === "`" ? "`" : "~"}{${m[1].length},}[ \\t]*${eof ? "(?:\\n\\s*)?" : "\\n\\s*"}$`);
  return close.test(t.raw);
}

// ── text that is still being written ─────────────────────────────────────

/**
 * The source of the block being written with the unfinished markup on its
 * last line closed (or, when nothing follows it yet, left out), so `**bold`
 * reads as bold rather than flashing its asterisks. Only for display: the next
 * frame starts again from the real text.
 */
function closeTail(src: string): string {
  const raw = src.replace(/\s+$/, "");
  // Inside a fence (a code block in a list item, say) every character is meant literally.
  if ((raw.match(/^[ \t>]*(?:`{3,}|~{3,})/gm)?.length ?? 0) % 2) return src;
  const nl = raw.lastIndexOf("\n");
  const line = raw.slice(nl + 1);
  if (/^[ \t>]*(?:`{3,}|~{3,})/.test(line)) return src;
  const fixed = closeLine(line);
  return fixed === line ? src : raw.slice(0, nl + 1) + fixed;
}

/**
 * One line of text being written, with its unfinished `code span`, **strong**,
 * ~~strike~~ or [link](url closed. A marker with nothing after it yet is left
 * out instead.
 */
export function closeLine(s: string): string {
  // A lone `*` at the end is the first half of `**` (or a bullet whose space has not come): after "2. " it
  // would draw an empty sublist for one frame and move the line. Left out until the next character.
  if (/(^|\s)\*$/.test(s)) s = s.slice(0, -1);
  // Code spans first: inside one, nothing else counts.
  let open = 0;
  let openAt = -1;
  let from = 0;
  const outside: [number, number][] = [];
  for (let i = 0; i < s.length; ) {
    if (!open && s[i] === "\\") {
      i += 2;
      continue;
    }
    if (s[i] !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (s[j] === "`") j++;
    if (!open) {
      outside.push([from, i]);
      open = j - i;
      openAt = i;
    } else if (j - i === open) {
      open = 0;
      from = j;
    }
    i = j;
  }
  let close = "";
  if (open) {
    if (/\S/.test(s.slice(openAt + open))) close = "`".repeat(open);
    else s = s.slice(0, openAt);
  } else outside.push([from, s.length]);
  // Strong and strike outside code spans (escapes blanked out, segments kept apart).
  const plain = outside.map(([a, b]) => s.slice(a, b).replace(/\\[\s\S]/g, "  ")).join("\u0000");
  const opens: [number, string][] = [];
  let cut = s.length;
  for (const mark of ["**", "~~"]) {
    const at = unmatched(plain, mark);
    if (at < 0) continue;
    const pos = mapBack(outside, at);
    const after = s.slice(pos + 2) + close;
    if (!/\S/.test(after)) cut = Math.min(cut, pos);
    else if (/^\S/.test(after)) opens.push([pos, mark]);
  }
  if (cut < s.length) return s.slice(0, cut);
  // Inner markers close first.
  for (const [, mark] of opens.sort((a, b) => b[0] - a[0])) close += mark;
  // (Right behind the last word: after a space they would close nothing and show.)
  if (close) return s.trimEnd() + close + s.slice(s.trimEnd().length);
  // [label](partial-url: a link until the rest of it arrives.
  const link = /\[[^\]\n\0]*\]\([^)\s\0]*$/.exec(plain);
  if (link) return s + ")";
  return s;
}

/** Index of the last unmatched `mark` in `s`, or -1. */
function unmatched(s: string, mark: string): number {
  let count = 0;
  let last = -1;
  for (let i = s.indexOf(mark); i >= 0; i = s.indexOf(mark, i + mark.length)) {
    count++;
    last = i;
  }
  return count % 2 ? last : -1;
}

/** A position in the joined outside-code text, back in the line. */
function mapBack(outside: [number, number][], at: number): number {
  let p = 0;
  for (const [a, b] of outside) {
    const len = b - a;
    if (at < p + len) return a + (at - p);
    p += len + 1;
  }
  return outside.length ? outside[outside.length - 1][1] : 0;
}

// ── fading in what just arrived ──────────────────────────────────────────

/** A browser draws a text anew from its first letter to its last for every word that goes on in it: after so many another begins. */
const LONG = 100;

/**
 * The characters that arrived in the last fade window stand in a span that fades in, `age` ms into its fade (a tail is
 * redone now and then, so a fade must continue rather than restart). Only what comes after a pause: words that follow
 * each other join those before them, and from the half of a fade on (97 hundredths) nobody sees it any more.
 */
class Fade {
  private key = "";
  private hist: { len: number; t: number }[] = [];

  /**
   * `before`: rendered text ahead of `el` that belongs to the same block (a paragraph's kept part). Gives the
   * last text, for the words that go on there.
   */
  apply(el: HTMLElement, key: string, before = 0): Edge | undefined {
    const text = lastText(el);
    if (!text || reducedMotion()) return text && { text };
    if (key !== this.key) {
      this.key = key;
      this.hist = [{ len: 0, t: performance.now() - 16 }];
    }
    const [fresh, age] = this.came(before + (el.textContent?.length ?? 0));
    if (text.parentElement?.closest("pre, code")) return { text, still: true };
    if (fresh <= 0 || fresh >= 600) return;
    const { data } = text, was = Math.max(0, data.length - fresh), at = was + gap(data[was - 1] ?? "", data.slice(was));
    if (seen(age) || at === data.length) return { text };
    const words = at ? text.splitText(at) : text;
    const span = document.createElement("span");
    words.replaceWith(span);
    span.append(words);
    return { text: words, span, anim: fadeIn(span, age) };
  }

  /** It is `len` long now: how much of it still fades in, and how far that is. */
  private came(len: number): [fresh: number, age: number] {
    const now = performance.now(), duration = motionMs("--t");
    this.hist.push({ len, t: now });
    while (this.hist.length > 2 && this.hist[1].t <= now - duration) this.hist.shift();
    return [len - this.hist[0].len, Math.min(duration, now - (this.hist[1]?.t ?? now))];
  }

  /** `add` goes on at the end of a text. */
  go(edge: Edge, add: string, tail: Tail): boolean {
    const still = edge.still || reducedMotion() || !this.hist.length;
    const [fresh, age] = still ? [0, 0] : this.came(this.hist.at(-1)!.len + add.length);
    if (fresh >= 600) return false;
    const { span } = edge, fades = !!span && edge.text.parentNode === span, shown = still || seen(age);
    if (shown && !fades) edge.text = write(edge.text, add, tail);
    else if (!shown && fades && age && edge.anim?.playState === "running") edge.text.appendData(add);
    else {
      // Another text begins, but not within a word.
      const at = gap(edge.text.data, add), words = add.slice(at);
      if (at) edge.text.appendData(add.slice(0, at));
      if (!words) return true;
      if (shown) edge.text = put(document.createTextNode(words), span!, tail);
      else {
        // The first after a pause. What faded in before them is done: it joins the words before the span, and the span goes to the end.
        edge.anim?.cancel();
        const box = edge.span ??= document.createElement("span"), before = box.previousSibling;
        let text = box.firstChild as Text | null;
        if (text && before instanceof Text && (before.parentNode !== tail.box || tail.live?.includes(before))) write(before, text.data, tail);
        else {
          if (text) box.before(text), lives(text, tail);
          box.append(text = document.createTextNode(""));
        }
        if (!fades) put(box, edge.text, tail);
        text.data = words;
        edge.text = text;
        edge.anim = fadeIn(box, age);
      }
    }
    return true;
  }
}

const seen = (age: number) => age >= motionMs("--t") / 2;

function fadeIn(span: HTMLElement, age: number) {
  const anim = move(span, [{ opacity: 0.65 }, { opacity: 1 }], "--t", "--ease");
  if (anim && age) anim.currentTime = age;
  return anim;
}

/** A paragraph being written knows its nodes that will be redone. */
const lives = (n: Node, tail: Tail) => { if (n.parentNode === tail.box) tail.live?.push(n); };
function put<T extends ChildNode>(node: T, behind: ChildNode, tail: Tail): T {
  behind.after(node);
  lives(node, tail);
  return node;
}

/** At the end of a text, or in another behind it when that is long enough: gives the last one. */
function write(text: Text, add: string, tail: Tail): Text {
  const at = text.data.length < LONG ? add.length : gap(text.data, add);
  if (at) text.appendData(add.slice(0, at));
  return at < add.length ? put(document.createTextNode(add.slice(at)), text, tail) : text;
}

/** Where in `add`, which goes on behind `text`, another text may begin: behind a space, or between two signs of Chinese or
 * Japanese. All other letters may belong together, and browsers don't always draw those of two texts together. */
function gap(text: string, add: string): number {
  const at = ((text.at(-1) ?? " ") + add).search(GAP);
  return at < 0 ? add.length : at - 1;
}
const GAP = /(?<=\s)|(?<=[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}])(?=[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}])/u;

/** The last non-blank text node, found from the end. */
function lastText(root: Node): Text | undefined {
  for (let node: Node | null = root.lastChild; node; node = node.lastChild ?? prevNode(node, root)) {
    if (node instanceof Text && node.data.trim()) return node;
  }
}

/** The node before `n` in document order (its previous sibling's deepest last descendant comes later). */
function prevNode(n: Node, root: Node): Node | null {
  for (let x: Node | null = n; x && x !== root; x = x.parentNode) if (x.previousSibling) return x.previousSibling;
  return null;
}

// ── keeping a selection while nodes are replaced ─────────────────────────

type End = { at: number } | { node: Node; offset: number };
export interface SavedSelection {
  anchor: End;
  focus: End;
}

const inside = (nodes: Node[], n: Node | null) => !!n && nodes.some((o) => o === n || o.contains(n));

/** Where a (non-empty) selection that touches `nodes` is, as text offsets into them. */
export function saveSelection(nodes: Node[]): SavedSelection | null {
  // An empty/new block cannot contain a selection.
  if (!nodes[0]?.parentNode) return null;
  const sel = selected();
  if (!sel) return null;
  const a = inside(nodes, sel.anchorNode);
  const f = inside(nodes, sel.focusNode);
  if (!a && !f) return null;
  const offset = (node: Node, off: number) => {
    const r = document.createRange();
    r.setStartBefore(nodes[0]);
    r.setEnd(node, off);
    return r.toString().length;
  };
  return {
    anchor: a ? { at: offset(sel.anchorNode!, sel.anchorOffset) } : { node: sel.anchorNode!, offset: sel.anchorOffset },
    focus: f ? { at: offset(sel.focusNode!, sel.focusOffset) } : { node: sel.focusNode!, offset: sel.focusOffset },
  };
}

/** Put a saved selection back, now over `nodes` (the same text, rendered again). */
export function restoreSelection(s: SavedSelection, nodes: Node[]) {
  const find = (e: End): [Node, number] | null => {
    if ("node" in e) return e.node.isConnected ? [e.node, e.offset] : null;
    let n = e.at;
    let end: [Node, number] | null = null;
    for (const top of nodes) {
      const w = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
      for (let t = top instanceof Text ? top : (w.nextNode() as Text | null); t; t = top instanceof Text ? null : (w.nextNode() as Text | null)) {
        if (n <= t.data.length) return [t, n];
        n -= t.data.length;
        end = [t, t.data.length];
      }
    }
    return end;
  };
  const a = find(s.anchor);
  const f = find(s.focus);
  if (a && f) select(a[0], a[1], f[0], f[1]);
}

/** Replace `old` with `fresh` under `parent`, keeping the selection and a code block's or table's horizontal scroll. */
function swap(parent: Node, old: Node[], fresh: Node[]) {
  const keep = saveSelection(old);
  const first = old.find((n) => n.parentNode === parent);
  const scroll = first instanceof HTMLElement ? scrollOf(first) : 0;
  if (first) {
    for (const n of fresh) parent.insertBefore(n, first);
    for (const n of old) n.parentNode?.removeChild(n);
  } else for (const n of fresh) parent.appendChild(n);
  if (scroll && fresh[0] instanceof HTMLElement) {
    const el = scroller(fresh[0]);
    if (el) el.scrollLeft = scroll;
  }
  if (keep) restoreSelection(keep, fresh);
}

const scroller = (el: HTMLElement): HTMLElement | null => (el.classList.contains("code-block") ? el.querySelector("pre") : el.classList.contains("table-wrap") ? el : null);
const scrollOf = (el: HTMLElement) => scroller(el)?.scrollLeft ?? 0;

// ── handing a streamed reply to its committed message ────────────────────

/**
 * When a reply is committed, its live copy unmounts and the message mounts in
 * the transcript with the same text. The live renderer is parked for a moment
 * so the message can take its DOM as it is: no second render, no jump, and a
 * selection inside it survives.
 */
const parked: { r: StreamRenderer; text: string; at: number; sel: SavedSelection | null }[] = [];
let sweep: ReturnType<typeof setTimeout> | undefined;

export function park(r: StreamRenderer, text: string) {
  if (!text) return;
  const now = performance.now();
  parked.push({ r, text, at: now, sel: saveSelection(Array.from(r.root.childNodes)) });
  while (parked.length > 6 || (parked.length && parked[0].at < now - 3000)) parked.shift();
  clearTimeout(sweep);
  sweep = setTimeout(() => (parked.length = 0), 3000);
}

/** A parked renderer showing `text`, moved into `root` (or null). */
export function adopt(text: string, root: HTMLElement, answer = false, placement = false): StreamRenderer | null {
  const i = parked.findIndex((p) => p.text === text && p.r.answer === answer && !!p.r.placement === placement);
  if (i < 0) return null;
  const [p] = parked.splice(i, 1);
  p.r.moveTo(root);
  // The same words can start a different turn. Never replace a newer
  // selection (for instance, in the reasoning just above that answer).
  if (p.sel && document.getSelection()?.isCollapsed) restoreSelection(p.sel, Array.from(root.childNodes));
  return p.r;
}
