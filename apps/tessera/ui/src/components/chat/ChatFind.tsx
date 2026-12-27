// Finding in a chat (Ctrl+F). What an agent did is folded away and its beginning may not be loaded, so the hits are
// looked for in what the chat holds, not in what is drawn. Going to one opens what holds it, and nothing else; what was
// opened for the one before closes again.
import { Show, createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import { historyTo } from "../../lib/history";
import { Marks, countIn, inView, matcher, openTo, placesIn, type FindQuery, type Finder } from "../../lib/find";
import { parseAttachedFile, typedText } from "../../lib/images";
import { plainMarkdown } from "../../lib/snippet";
import { stepWords } from "../../lib/stepWords";
import { historyPaging, loadOlderHistory, plainText, type SessionState, type ToolResultEntry } from "../../lib/store";
import { bothEnds, commandOutput } from "../../lib/commandOutput";
import { argsObject, detailsDiff, prettyArgs, quietTool, toolPresentation } from "../../lib/tools";
import { covered } from "../../lib/told";
import { WOKE, foldAt, itemSeq, type Item } from "../../lib/transcript";
import { prefs } from "../../lib/prefs";
import { jumpTarget, setJumpTarget, toastError } from "../../lib/ui";
import { FindBar } from "../FindBar";
import { noteWords } from "./Messages";
import type { TranscriptScroll } from "./TranscriptScroll";

/** One place in the chat: the `i`th hit in part `part` of row `key`. */
interface Hit {
  key: string;
  part: number;
  i: number;
  seq: number;
}
interface Row {
  key: string;
  seq: number;
  /** Its words. A step has three of them: its line, what was called, what came back. */
  parts: string[];
}

const plain = (text: string) => plainMarkdown(text.replace(/^(`{3,}|~{3,})[ \t]*visual\b[^]*?(?:^\1[ \t]*$|$(?![^]))/gm, " "));
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Steps whose line says all that was called (ToolCard.tsx). */
const TOLD = /^(read|grep|glob|LS|job|web_search|web_fetch|skill|docs|share_file|browser)$/;
/** The app's own words around those of the chat: how long it worked, who speaks, what a part of a step is called. */
const FRAME = ".turn-fold-head, .steps-head, .thinking-label, .tool-meta, .tool-sec-head, .tool-audit, .load-more, .item-speaker, .compaction-label, .wake-head";

/** What a row says, once it is there to read. Nothing: it has no words of its own. */
function wordsOf(it: Item, results: Record<string, ToolResultEntry>): string[] | undefined {
  switch (it.k) {
    case "user":
      return [[typedText(it.entry.content, ""), ...it.entry.content.flatMap((p) => (p.type === "text" && parseAttachedFile(p.text)?.name) || [])].join("\n")];
    case "authored":
      return it.author === WOKE ? undefined : [plain(plainText(it.entry.content))];
    case "report":
      return [plain(plainText(it.entry.content))];
    case "goal":
      return [plainText(it.entry.content)];
    case "harness":
      return [noteWords(plainText(it.entry.content)).join(" ")];
    case "reports":
      return [it.items.map((r) => plain(plainText(r.entry.content))).join("\n")];
    case "text":
    case "narr":
    case "thinking":
      return [plain(it.text)];
    case "notice":
      return [it.entry.text];
    case "compaction":
      return it.entry.external ? undefined : [plain(it.entry.summary)];
    case "orphan":
      return quietTool(it.entry.tool, {}, it.entry) ? undefined : ["", "", plainText(it.entry.content)];
    case "tool": {
      const { id, name, arguments: args } = it.call, result = results[id];
      if (quietTool(name, args, result)) return;
      const { kind, args: own } = toolPresentation(name, args), o = argsObject(own);
      const typed = o?.command ?? o?.cmd, diff = result && detailsDiff(result.details);
      const said = result ? plainText(result.content) : "";
      const { verb, what, where } = stepWords(name, args, !result, () => undefined, said, !!result?.is_error);
      return [
        [verb, what, where && `on ${where}`].filter(Boolean).join(" "),
        // (A line that says all of it is not told twice.)
        typeof typed === "string" ? (what === typed ? "" : typed) : diff || TOLD.test(kind) ? "" : prettyArgs(own),
        diff ?? (kind === "bash" ? commandOutput(said, result?.details) : bothEnds(said)),
      ];
    }
  }
}

export default function ChatFind(props: {
  session: SessionState;
  asked: number;
  items: () => Item[];
  /** The turn's line `key`: its work is on the page. */
  open: (key: string) => boolean;
  toggle: (key: string) => void;
  /** Draws what entry `seq` holds, folded away or not. */
  reveal: (seq: number) => void;
  /** So many of the newest rows are drawn, at least. */
  draw: (rows: number) => void;
  scroll: TranscriptScroll;
  page: HTMLElement;
  close: () => void;
}) {
  const scroller = props.page.parentElement!, tile = props.page.closest<HTMLElement>(".chat")!;
  const marks = new Marks();
  const [query, setQuery] = createSignal<RegExp>();
  const [at, setAt] = createSignal<Hit>();
  const [busy, setBusy] = createSignal(false);
  let alive = true, turn = 0;

  // ── what there is to find ──────────────────────────────────────────────
  const known = new WeakMap<Item, { parts?: string[]; result?: unknown }>();
  const rows = createMemo(() => {
    const results = props.session.results, out: Row[] = [], told = new Set<Item>();
    const add = (row: Item) => {
      for (const it of row.k === "steps" ? row.items : [row]) {
        const result = it.k === "tool" ? results[it.call.id] : undefined;
        let words = known.get(it);
        if (!words || words.result !== result) known.set(it, (words = { parts: wordsOf(it, results), result }));
        if (words.parts) out.push({ key: it.key, seq: itemSeq(it), parts: words.parts });
      }
    };
    // Hidden, the work isn't on the page however one asks for it.
    const work = prefs.work !== "hidden";
    for (const it of props.items()) {
      if (it.k !== "fold") told.has(it) || add(it);
      else if (work) {
        it.body.forEach(add);
        for (const row of it.shown) told.add(row);
      }
    }
    return out;
  });
  const hits = createMemo(() => {
    const re = query(), out: Hit[] = [];
    if (re) for (const { key, seq, parts } of rows()) parts.forEach((text, part) => {
      for (let i = 0, n = countIn(text, re); i < n; i++) out.push({ key, seq, part, i });
    });
    return out;
  });
  const indexOf = (h: Hit | undefined) => (h ? hits().findIndex((x) => x.key === h.key && x.part === h.part && x.i === h.i) : -1);

  // ── where it stands ────────────────────────────────────────────────────
  const rowOf = (key: string) => props.page.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  /** Not in the part of a line that is cut off at the tile's edge. */
  const shows = (place: Range) => {
    const line = place.startContainer.parentElement!.closest(".step-words, .tool-sum, .thinking-preview");
    const box = line?.getBoundingClientRect(), at = place.getBoundingClientRect();
    return !box?.width || (at.right <= box.right + 1 && at.bottom <= box.bottom + 1);
  };
  /** The place of a hit in its row as the row is drawn now, if that shows it. `most`: the nearest there is. */
  const placeIn = (row: HTMLElement, h: Hit, most = false): Range | undefined => {
    const re = query()!, head = row.querySelector(".tool-head"), body = row.querySelector(".tool-body");
    const pick = (root: Element | null | undefined, aside = FRAME) => {
      const all = root ? placesIn(root, re, undefined, aside) : [], place = all[h.i];
      return place && (most || shows(place)) ? place : most ? all.at(-1) : undefined;
    };
    const called = body?.querySelector(".asked");
    return !head ? pick(row) : h.part === 2 ? pick(body, `${FRAME}, .asked`) : h.part ? pick(called) : pick(head) ?? pick(called);
  };
  let now: Range | undefined;
  const paint = () => {
    const re = query();
    if (!re) return marks.clear();
    const h = at(), row = h && rowOf(h.key);
    if (row && !(now?.startContainer.isConnected && !now.collapsed)) now = placeIn(row, h);
    marks.show(placesIn(props.page, re, undefined, FRAME), now);
  };

  /** What was opened to show a hit: a turn's work, and lines of it. */
  let fold: string | undefined, lines: HTMLElement[] = [];
  /** Pages of earlier messages that are drawn, wherever the reader is, for the hits in them. */
  const pages: Element[] = [];
  const putAway = (next?: Hit) => {
    const row = next && rowOf(next.key);
    lines = lines.filter((el) => {
      if (row?.contains(el)) return true;
      if (el.isConnected && el.ariaExpanded === "true") el.click();
    });
    if (fold && (!next || foldAt(untrack(props.items), next.seq)?.key !== fold)) {
      if (props.open(fold)) props.toggle(fold);
      fold = undefined;
    }
  };
  const go = async (h: Hit) => {
    const run = ++turn, valid = () => alive && run === turn;
    setAt(h);
    now = undefined;
    putAway(h);
    let row = rowOf(h.key);
    if (!row) {
      const items = untrack(props.items), work = foldAt(items, h.seq);
      // (An answer stands on the page whether its turn's work is open or not.)
      if (!items.some((it) => it.key === h.key)) {
        if (work && !props.open(work.key)) fold = work.key;
        props.reveal(h.seq);
      }
      const from = items.findIndex((it) => itemSeq(it) >= h.seq);
      props.draw(items.length - Math.max(0, work ? Math.min(from, items.indexOf(work)) : from) + 10);
      // Steps outside a turn's work are behind one line.
      const group = items.find((it) => it.k === "steps" && it.items.some((x) => x.key === h.key));
      const line = group && rowOf(group.key)?.querySelector<HTMLElement>(".steps-head[aria-expanded=false]");
      if (line) {
        line.click();
        lines.push(line);
      }
    }
    const tried = new Set<Element>();
    for (let i = 0; i < 40; i++) {
      row = rowOf(h.key);
      // Off screen it isn't laid out: then nobody could say where in it the hit is.
      row?.classList.remove("settled");
      const page = row?.closest(".item-page.settled");
      if (page) pages.push(page), page.classList.remove("settled");
      now = row ? placeIn(row, h) : undefined;
      if (now) break;
      // Closed, or cut short: the next line of it, and the one that says there is more.
      const more = [...(row?.querySelectorAll<HTMLElement>("[aria-expanded=false]:not([aria-haspopup], .ivis-more), .tool-body .link-btn") ?? [])].find((el) => !tried.has(el));
      if (more) {
        tried.add(more);
        more.click();
        if (more.hasAttribute("aria-expanded")) lines.push(more);
        continue;
      }
      // (A part that draws it can still be on its way.)
      if (row && i > 12) break;
      await frame();
      if (!valid()) return;
    }
    if (!row) return paint();
    now ??= placeIn(row, h, true);
    if (now) openTo(now, scroller);
    if (!now || !inView(now, scroller, covered(props.page))) props.scroll.showFigure(row, now);
    paint();
  };

  // ── looking ────────────────────────────────────────────────────────────
  /** Further back in the history, until there is a hit. */
  const older = async () => {
    const run = ++turn, id = props.session.info.id, before = hits().length;
    const valid = () => alive && run === turn;
    setBusy(true);
    try {
      while (valid() && props.session.hasOlderHistory && hits().length === before) {
        const page = historyPaging.pages.get(id);
        await loadOlderHistory(id);
        if (historyPaging.pages.get(id) === page) break;
      }
      return valid() && hits().length > before;
    } catch (e) {
      if (valid()) toastError(e, "Could not search earlier messages");
    } finally {
      if (valid()) setBusy(false);
    }
  };
  /** The row one reads: the last one in view. */
  const reading = (order: Map<string, number>) => {
    const end = scroller.getBoundingClientRect().bottom;
    for (const el of [...props.page.querySelectorAll<HTMLElement>("[data-key]")].reverse()) {
      const i = order.get(el.dataset.key!), box = el.getBoundingClientRect();
      if (i !== undefined && box.height && box.top < end) return i;
    }
    return order.size;
  };
  /** What the bar is asked for. A hit of the search over all chats leads here with its words. */
  const [ask, setAsk] = createSignal<{ asked: number; words?: string }>();
  /** The step that printed them. */
  let there: string | undefined;
  createEffect(on(() => props.asked, async (asked) => {
    const target = jumpTarget(), find = target?.sessionId === props.session.info.id && target.find;
    if (!find) return setAsk({ asked });
    const valid = () => alive && jumpTarget() === target;
    await historyTo(target.sessionId, target.seq, valid).catch(() => {});
    if (!valid()) return;
    const printed = props.session.entries.find((e) => e.seq === target.seq);
    const row = rows().find((r) => printed?.kind === "tool_result" && (r.key === `c:${printed.call_id}` || r.seq === printed.seq));
    // In one piece as they were typed, or else the longest of them: that search takes them from anywhere in the output.
    const words = [find, ...(find.match(/[\p{L}\p{N}_.-]+/gu) ?? []).sort((a, b) => b.length - a.length)]
      .find((text) => countIn(row?.parts[2] ?? "", matcher({ text, case: false, word: false })!));
    if (words) {
      there = row!.key;
      setJumpTarget(null);
      return setAsk({ asked, words });
    }
    // Not in what the page shows of it, or not to be had: to the message, as other hits do.
    props.scroll.jumpTo(target);
    if (!ask()) props.close();
  }));

  const finder: Finder = {
    up: true,
    async look(q: FindQuery) {
      const re = matcher(q), was = at();
      turn++;
      setBusy(false);
      setQuery(re);
      now = undefined;
      if (!re) {
        setAt(undefined);
        return marks.clear();
      }
      const order = new Map(rows().map((r, i) => [r.key, i]));
      const from = (was && order.get(was.key)) ?? reading(order);
      const all = hits(), near = all.find((h) => h.key === there && h.part === 2) ?? all.findLast((h) => {
        const i = order.get(h.key)!;
        return i < from || (i === from && (was?.key !== h.key || h.part < was.part || (h.part === was.part && h.i <= was.i)));
      });
      there = undefined;
      if (all.length) return go(near ?? all[0]);
      if (await older()) return go(hits().at(-1)!);
      if (query() !== re) return;
      setAt(undefined);
      marks.clear();
    },
    async step(dir) {
      const n = hits().length, from = indexOf(at());
      if (!n) return;
      let i = from < 0 ? n - 1 : from + dir;
      if (i < 0 && props.session.hasOlderHistory) {
        const run = turn + 1;
        if (await older()) i = hits().length - n - 1;
        else if (!alive || run !== turn) return;
      }
      return go(hits()[(i + hits().length) % hits().length]);
    },
    found: () => query() && { at: at() ? hits().length - indexOf(at()) : 0, of: hits().length, more: props.session.hasOlderHistory, busy: busy() },
    close: () => {
      turn++;
      marks.clear();
    },
  };

  // Rows come and go, words are written: the marks go along, a moment later.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watch = new MutationObserver(() => { timer ??= setTimeout(() => { timer = undefined; paint(); }, 120); });
  createEffect(on(query, (re) => (re ? watch.observe(props.page, { subtree: true, childList: true, characterData: true }) : watch.disconnect())));
  onCleanup(() => {
    alive = false;
    turn++;
    clearTimeout(timer);
    watch.disconnect();
    marks.clear();
    for (const page of pages) page.classList.add("settled");
  });

  return <Show when={ask()}>{(a) => <FindBar tile={tile} label="Find in chat" finder={finder} asked={a().asked} words={a().words} close={props.close} />}</Show>;
}
