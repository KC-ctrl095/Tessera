// "@" in the message box: a file of the chat's folder, a note, another chat, a bot, in one list, the closest first.
// What is picked stands in the text by its name and is one piece: it looks like one, and goes with one Backspace.
// What the name is for goes with the message (lib/named.ts). Comes with the first focus of a box.
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import "../../styles/at.css";
import type { Bot } from "../../proto/Bot";
import type { ContentPart } from "../../proto/ContentPart";
import { paneSettings } from "../../lib/actions";
import { brief, namesPart, piecesOf, type Names } from "../../lib/named";
import { nameRank } from "../../lib/search";
import { botById, call, isRoom, startFolder, state } from "../../lib/store";
import { lsGet, lsSet } from "../../lib/util";
import { workspaceServer } from "../../lib/workspace";
import { when } from "../../lib/when";
import { BotAvatar, sessionLabel } from "../bots";
import { Icon } from "../icons";
import { Snippet } from "../Snippet";
import type { Box } from "./ComposerKeys";
import { FileIcon } from "../files/FileIcon";

interface Hit {
  /** What stands behind the "@". */
  name: string;
  /** What it is for. A bot is its name. */
  to?: string;
  kind: "File" | "Note" | "Chat" | "Bot";
  title: string;
  /** Quiet, at its right: the folder, when it was, what the bot does. */
  where: string;
  bot?: Bot;
  rank: number;
}

const MOST = 8;
/** The most of one kind while others fit too. */
const SAME = 4;

// ── what was picked on this device ───────────────────────────────────────
// So a text that waits here, or is said again, still means the same after a restart.
const KEY = "tessera.at", KEPT = 60;
const [picked, setPicked] = createSignal<{ server: string; names: Names }>(lsGet(KEY, { server: "", names: {} }));
const names = (): Names => (picked().server === workspaceServer() ? picked().names : {});
/** (Also what came with a message that is said again, perhaps from another device.) */
export const keep = (more: Names) => {
  const all = Object.entries(names()).filter(([n]) => !(n in more));
  setPicked({ server: workspaceServer() ?? "", names: Object.fromEntries([...all, ...Object.entries(more)].slice(-KEPT)) });
  lsSet(KEY, picked());
};

/** The bots there are to speak to here: the members of a channel, else everybody. */
const people = (box: Box) => {
  const i = box.session()?.info;
  return i && isRoom(i) ? i.members.map((id) => botById(id)).filter((b): b is Bot => !!b) : state.bots;
};

/** What goes with a message besides its words. */
export const namedIn = (text: string): ContentPart | undefined => namesPart(text, names());

/** The last two folders say where a file is; the rest is where all are. */
const folderOf = (path: string) => {
  const all = path.split("/").slice(0, -1);
  return (all.length > 2 ? "…/" : "") + all.slice(-2).join("/");
};

export function atNames(box: Box) {
  const [hits, setHits] = createSignal<Hit[]>([]);
  const [now, setNow] = createSignal(0);
  const [query, setQuery] = createSignal("");
  /** Escape closed the list for the "@" at this place. */
  let left = -1, run = 0;
  const close = () => { run++; setHits([]); };

  /** The text, with the names that are one piece in it: what was picked, and the bots. */
  const pieces = () => piecesOf(box.text(), { ...Object.fromEntries(people(box).map((b) => [b.handle, ""])), ...names() });

  /** What is typed behind an "@", up to the cursor, and where it begins. */
  const typed = () => {
    const el = box.el(), end = el.selectionStart, m = end === el.selectionEnd && /(?:^|[\s(])@([^\s@][^\n@]{0,47})?$/.exec(el.value.slice(0, end));
    if (!m) return;
    const q = m[1] ?? "", from = end - q.length;
    // A whole name is there already: what comes after it is only text.
    let at = 0;
    for (const p of pieces()) {
      if (p.name !== undefined && at === from - 1 && (end > at + p.text.length || p.to)) return;
      at += p.text.length;
    }
    return { q, from };
  };

  // ── files: the server looks ──────────────────────────────────────────
  const folder = () => paneSettings(box.paneId).cwd || startFolder() || "";
  let known = { folder: "", at: 0, lists: new Map<string, string[]>() };
  const files = async (q: string): Promise<string[]> => {
    const dir = folder();
    if (known.folder !== dir || Date.now() - known.at > 10_000) known = { folder: dir, at: Date.now(), lists: new Map() };
    const { lists } = known, had = lists.get(q);
    if (had) return had;
    // Nothing had fewer letters in it: nothing has more.
    for (let n = 1; n < q.length; n++) if (lists.get(q.slice(0, n))?.length === 0) return [];
    const got = await call<string[]>({ method: "find_files", params: { path: dir, query: q, limit: MOST } }).catch(() => []);
    lists.set(q, got);
    return got;
  };
  const fileHit = (q: string) => (path: string): Hit => {
    const title = path.slice(path.lastIndexOf("/") + 1), dir = folder().replace(/[\\/]+$/, "");
    return { name: /\s/.test(path) ? `"${path}"` : path, to: `file ${dir}/${path}`, kind: "File", title, where: folderOf(path), rank: q.includes("/") ? 3 : nameRank(title, q) || 0.5 };
  };

  // ── the rest is here ─────────────────────────────────────────────────
  const here = (q: string): Hit[] => {
    const info = box.session()?.info, bot = info && !isRoom(info) ? botById(info.bot_id) : undefined;
    // (A bot that reads only its own chats could not open another one.)
    const reads = (i: { bot_id?: string | null; members: string[] }) => !bot || (bot.read_other_chats ?? !bot.own_memory) || i.bot_id === bot.id || i.members.includes(bot.id);
    const rank = (...of: string[]) => (q ? Math.max(...of.map((n) => nameRank(n, q))) : 1);
    const late = <T extends { updated_at: number }>(l: T[]) => l.sort((a, b) => b.updated_at - a.updated_at);
    return [
      ...people(box).map((b): Hit => ({ name: b.handle, kind: "Bot", title: b.name, where: b.role, bot: b, rank: rank(b.name, b.handle) })),
      ...late(Object.values(state.notes).filter((n) => !n.archived && n.title.trim()))
        .map((n): Hit => ({ name: brief(n.title), to: `note ${n.id}`, kind: "Note", title: n.title, where: when(n.updated_at), rank: rank(n.title) })),
      ...late(Object.values(state.sessions).map((s) => s.info).filter((i) => (i.kind === "chat" || i.kind === "channel") && !i.private && !i.internal && !i.archived && i.id !== info?.id && i.title.trim() && reads(i)))
        .map((i): Hit => ({ name: brief(i.title), to: `chat ${i.id}`, kind: "Chat", title: sessionLabel(i), where: when(i.updated_at), rank: rank(i.title) })),
    ].filter((h) => h.rank > 0);
  };
  /** The closest first; what is as close in the order bot, file, note, chat. A few of each kind before more of one. */
  const inOrder = (all: Hit[], most: number) => {
    const kinds = ["Bot", "File", "Note", "Chat"], count: Record<string, number> = {};
    const sorted = [...all].sort((a, b) => b.rank - a.rank || kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
    const first = sorted.filter((h) => (count[h.kind] = (count[h.kind] ?? 0) + 1) <= most);
    return [...first, ...sorted.filter((h) => !first.includes(h))].slice(0, MOST).sort((a, b) => sorted.indexOf(a) - sorted.indexOf(b));
  };

  const look = async () => {
    const at = typed();
    if (left >= 0 && at?.from !== left) left = -1;
    if (!at || at.from === left || box.priv() || document.activeElement !== box.el()) return close();
    // In a channel an "@" alone is for its members.
    const room = !at.q && isRoom(box.session()?.info);
    const mine = ++run, { q } = at, list = here(q.trim()).filter((h) => !room || h.bot), found = room ? Promise.resolve([]) : files(q.trim());
    const show = (all: Hit[]) => { setQuery(q.trim()); setNow(0); setHits(all); };
    // Both at once, unless the files take their time: then they come at the end, and nothing moves.
    const soon = await Promise.race([found, new Promise<null>((r) => setTimeout(r, 120, null))]);
    if (mine !== run) return;
    const shown = inOrder([...list, ...(soon ?? []).map(fileHit(q))], q ? SAME : room ? MOST : 2);
    show(shown);
    if (soon) return;
    const late = await found;
    if (mine === run) setHits([...shown, ...late.map(fileHit(q))].slice(0, MOST));
  };

  const pick = (h: Hit) => {
    const at = typed(), el = box.el();
    if (!at) return close();
    // Another note of the same name is in the text already.
    let name = h.name;
    for (let n = 2; h.to && names()[name] && names()[name] !== h.to && el.value.includes(`@${name}`); n++) name = `${h.name} ${n}`;
    if (h.to) keep({ [name]: h.to });
    left = at.from;
    close();
    el.focus({ preventScroll: true });
    el.setSelectionRange(at.from, el.selectionStart);
    type(/^\s/.test(el.value.slice(el.selectionEnd)) ? name : `${name} `);
  };
  /** As typed: the box keeps what Ctrl+Z goes back to. */
  const type = (text: string) => {
    const el = box.el();
    if (document.execCommand(text ? "insertText" : "delete", false, text)) return;
    el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  };

  const key = (e: KeyboardEvent): boolean => {
    if (e.isComposing) return false;
    const el = box.el(), n = hits().length;
    if (n) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") return setNow((now() + (e.key === "ArrowDown" ? 1 : n - 1)) % n), true;
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.altKey)) return pick(hits()[now()]), true;
      if (e.key === "Escape") return (left = typed()?.from ?? -1), close(), true;
    }
    if (e.key !== "Backspace" || e.ctrlKey || e.metaKey || e.altKey || el.selectionStart !== el.selectionEnd) return false;
    let at = 0;
    const whole = pieces().find((p) => (at += p.text.length) === el.selectionStart);
    if (whole?.name === undefined) return false;
    el.setSelectionRange(at - whole.text.length, at);
    type("");
    return true;
  };

  /** The words in the box are what was said before, not the start of a name. */
  const quiet = () => { left = typed()?.from ?? -1; close(); };

  const List = () => {
    let list: HTMLDivElement | undefined;
    onMount(() => {
      const el = box.el(), look_ = () => void look();
      const moved = (e: KeyboardEvent) => { if (/^(Arrow(Left|Right)|Home|End)$/.test(e.key)) look_(); };
      el.addEventListener("keyup", moved);
      el.addEventListener("click", look_);
      el.addEventListener("blur", close);
      onCleanup(() => {
        el.removeEventListener("keyup", moved);
        el.removeEventListener("click", look_);
        el.removeEventListener("blur", close);
      });
    });
    // (The cursor is where it will be once the text is in the box.)
    createEffect(on(box.text, () => queueMicrotask(look), { defer: true }));
    createEffect(() => {
      if (!hits().length || !list) return;
      // The closest one is at the top: that is never under the tile's header.
      const head = list.closest(".chat")?.querySelector(".pane-head");
      if (head) list.style.setProperty("--room", `${list.parentElement!.getBoundingClientRect().top - head.getBoundingClientRect().bottom - 12}px`);
      list.children[now()]?.scrollIntoView({ block: "nearest" });
    });
    return (
      <Show when={hits().length}>
        <div ref={list} class="slash-pop at-pop" role="listbox" aria-label="Files, notes, chats and bots">
          <For each={hits()}>{(h, i) => (
            <button type="button" role="option" class="slash-item at-item" classList={{ active: i() === now() }} aria-selected={i() === now()}
              aria-label={`${h.kind} ${h.title}${h.where ? `, ${h.where}` : ""}`}
              onMouseMove={() => setNow(i())} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(h)}>
              <span class="at-sign">
                <Show when={h.bot} fallback={h.kind === "File" ? <FileIcon name={h.title} size={16} /> : <Icon name={h.kind === "Note" ? "note" : "chat"} size={16} />}>
                  <BotAvatar bot={h.bot} size={18} />
                </Show>
              </span>
              <span class="at-title"><Snippet text={h.title} query={query().slice(query().lastIndexOf("/") + 1)} raw /></span>
              <span class="at-where">{h.where}</span>
            </button>
          )}</For>
        </div>
      </Show>
    );
  };

  /** Under the text, as wide and as tall as it: the names stand out. */
  const Marks = () => {
    let el: HTMLDivElement | undefined;
    const fit = () => {
      const ta = box.el();
      if (!el) return;
      const { fontFamily, fontSize, fontWeight, letterSpacing, lineHeight, padding } = getComputedStyle(ta);
      Object.assign(el.style, { fontFamily, fontSize, fontWeight, letterSpacing, lineHeight, padding, width: `${ta.clientWidth}px`, height: `${ta.clientHeight}px` });
      el.scrollTop = ta.scrollTop;
    };
    onMount(() => {
      const ta = box.el(), ro = new ResizeObserver(fit);
      ro.observe(ta);
      ta.addEventListener("scroll", fit);
      onCleanup(() => {
        ro.disconnect();
        ta.removeEventListener("scroll", fit);
      });
    });
    const all = createMemo(pieces), some = createMemo(() => all().some((p) => p.name));
    createEffect(() => { if (some() && all()) requestAnimationFrame(fit); });
    return (
      <Show when={some()}>
        <div ref={(d) => { el = d; queueMicrotask(fit); }} class="at-marks" aria-hidden="true"><For each={all()}>{(p) => (p.name ? <mark>{p.text}</mark> : p.text)}</For>{"\u200b"}</div>
      </Show>
    );
  };
  return { key, quiet, List, Marks };
}
