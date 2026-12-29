// What a search finds, the same in the sidebar and in Ctrl+K: names first, then
// what was written, remembered, sent as a picture or a file, and said. Loaded with the first search.
import { Show, batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import "../styles/found.css";
import type { FileHit } from "../proto/FileHit";
import type { MemoryState } from "../proto/MemoryState";
import type { SearchHit } from "../proto/SearchHit";
import type { SessionInfo } from "../proto/SessionInfo";
import type { SharedFile } from "../proto/SharedFile";
import { take } from "../lib/mediaStore";
import { isAndroidApp } from "../lib/native";
import { onDemand } from "../lib/onDemand";
import { remembered, rememberedNow } from "../lib/remembered";
import { nameRank, searchNotes } from "../lib/search";
import { spelled } from "../lib/spelled";
import { api, call, chatInfo, refreshArchived, state } from "../lib/store";
import { unanswered } from "../lib/transport";
import { openSettings } from "../lib/ui";
import { when } from "../lib/when";
import { sessionLabel } from "./bots";
import { FileIcon } from "./files/FileIcon";
import { Icon } from "./icons";
import { noteList } from "./notes/NotesList";
import { Snippet } from "./Snippet";

const settingRows = onDemand(() => import("./settings/searchIndex"));
const settingPages = onDemand(() => import("./Settings"));

const KIND = /\b(photo|picture|image|screenshot|video|movie|clip|recording|file|document|attachment)s?\b/i;

/** What fits (`rank` above 0), the best first. Equal ones stay in their order. */
export const best = <T,>(items: readonly T[], rank: (item: T) => number): T[] =>
  items.map((x) => ({ x, r: rank(x) })).filter(({ r }) => r > 0).sort((a, b) => b.r - a.r).map(({ x }) => x);

/** A setting or something remembered: its words, where that is, and the way there. */
export interface Place {
  text: string;
  home: string;
  open: () => void;
}

export function createFinder(query: () => string) {
  const q = createMemo(() => query().trim());
  const [said, setSaid] = createSignal<SearchHit[]>([]);
  const [written, setWritten] = createSignal(new Map<string, string>());
  const [files, setFiles] = createSignal<FileHit[]>([]);
  const [searching, setSearching] = createSignal(false);
  /** The server answered that it couldn't look through the messages. */
  const [failed, setFailed] = createSignal(false);
  const [memory, setMemory] = createSignal<MemoryState | null>(null);
  void api.getMemory().then(setMemory, () => {});
  createEffect(on(rememberedNow, (now) => now && setMemory(now), { defer: true }));
  void settingRows.load();
  void settingPages.load();
  if (!state.archived) void refreshArchived().catch(() => {});

  const online = () => state.conn.state === "connected";
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** What the lists are the answer to. */
  let answered = "", closed = false;
  const show = (needle: string, hits: SearchHit[] = [], notes: [string, string][] = [], files: FileHit[] = [], error?: unknown) => batch(() => {
    answered = error ? "" : needle;
    setSaid(hits);
    setWritten(new Map(notes));
    setFiles(files);
    setFailed(!!error);
    setSearching(false);
  });
  const look = async (needle: string) => {
    let error: unknown;
    const [hits, notes, files] = await Promise.all([api.search(needle, 40).catch((e) => { error = e ?? true; return []; }), searchNotes(needle),
      call<FileHit[]>({ method: "search_files", params: { query: needle, limit: 24 } }).catch(() => [])]);
    if (closed || needle !== q() || needle === answered) return;
    if (!unanswered(error)) return show(needle, hits, notes.map((n) => [n.id, n.snippet]), files, error);
    // No answer isn't "nothing found": it is asked for again, as soon as there is a connection.
    clearTimeout(timer);
    if (online()) timer = setTimeout(look, 2000, needle);
  };
  createEffect(on([q, online], ([needle, up]) => {
    clearTimeout(timer);
    if (needle.length < 2) return show(needle);
    if (needle === answered) return void setSearching(false);
    batch(() => (setSearching(true), setFailed(false)));
    if (up) timer = setTimeout(look, 250, needle);
  }));
  onCleanup(() => { closed = true; clearTimeout(timer); });

  const named = (name: string) => (q() ? nameRank(name, q()) : 0);
  const newest = (list: SessionInfo[]) => list.filter((s) => !s.private).sort((a, b) => b.updated_at - a.updated_at);
  const here = createMemo(() => newest(Object.values(state.sessions).map((s) => s.info).filter((s) => !s.archived)));
  const kept = createMemo(() => newest([...(state.archived ?? [])]));
  const chats = createMemo(() => best([...here(), ...kept()].filter((s) => s.kind === "chat" || (s.kind === "job" && s.pinned)), (s) => named(sessionLabel(s))));
  const channels = createMemo(() => best(here().filter((s) => s.kind === "channel"), (s) => named(sessionLabel(s))));
  const names = {
    chats,
    channels,
    bots: createMemo(() => best(state.bots, (b) => Math.max(named(b.name), named(b.handle), Math.min(1, named(b.role))))),
    jobs: createMemo(() => best(state.jobs, (j) => named(j.name) || Math.min(1, named(j.prompt)))),
    notes: createMemo(() => best(noteList(), (n) => named(n.title) || Number(written().has(n.id) || named(n.preview) > 0))),
    /** Pictures, videos and other files by their names and by what was written with them, the newest first. */
    files,
    remembered: createMemo((): Place[] => q().length < 2 ? [] : remembered(memory()).filter(({ text }) => named(text))
      .map(({ target, ...entry }) => ({ ...entry, open: () => openSettings(target) }))),
    settings: createMemo((): Place[] => q().length < 3 ? [] : best([
      ...(settingPages.get()?.findPages(q()) ?? []).map((p) => ({ text: p.label, home: "Settings", open: () => openSettings(p.id) })),
      ...(settingRows.get()?.findRows(q()) ?? []).filter((r) => r.target.id !== "set-phone-assistant" || isAndroidApp)
        .map((r) => ({ text: r.label, home: r.home, open: () => openSettings(r.target) })),
    ], (p) => 1 + named(p.text))),
  };
  /** Where it was said: one hit for each chat (older servers send every message) that its name didn't find already. */
  const messages = createMemo(() => {
    const known = new Set([...chats(), ...channels()].map((s) => s.id));
    return said().filter((h) => !h.partial && !known.has(h.session_id) && known.add(h.session_id));
  });
  return {
    searching,
    failed,
    ...names,
    messages,
    /** Messages with some of the words, only where nothing at all has them all. */
    some: createMemo(() => (Object.values(names).some((list) => list().length) ? [] : said().filter((h) => h.partial))),
    /** The line of a note that has the words. */
    noteText: (id: string) => written().get(id),
    /** Asked for by their kind ("photos"): they are what is looked for. */
    filesFirst: () => KIND.test(q()),
  };
}
export type Finder = ReturnType<typeof createFinder>;

/** The chat's name, also one a newer rename gave it. */
export const hitTitle = (h: SearchHit) => {
  const chat = chatInfo(h.session_id);
  return chat ? sessionLabel(chat) : h.session_title || "Untitled chat";
};
/** What stands at the right of a hit: how often, from the archive, when. */
export const hitWhen = (h: SearchHit) =>
  [(h.count ?? 1) > 1 && `${h.count}×`, h.output && "Output", h.archived && "Archived", h.ts && when(h.ts)].filter(Boolean).join(" · ");

/** Under what was found, where the messages couldn't be looked through. */
export const UNREAD = "The messages couldn't be searched just now.";

/** The heading over what has only some of the words. */
export const SOME = "Nothing has all of these words. With some of them:";

/** A file's name, and what was written with it. A picture nobody asked for by its name goes by its words: it is there to be seen. */
export function fileLines(h: FileHit, query: string): { title: string; text: string } {
  const seen = /^(image|video)\//.test(h.file.mime) && (KIND.test(query) || !nameRank(h.file.name, query));
  return h.said && !seen ? { title: h.file.name, text: h.said } : { title: h.said || h.file.name, text: h.session_title };
}

/** A picture, small. What else it is has its sign. */
export function Still(props: { file: SharedFile }) {
  const [src, setSrc] = createSignal<string>();
  // (No more than a moment's worth of data for a stamp.)
  if (props.file.mime.startsWith("image/")) {
    const got = take(props.file, { max: 3 << 20 });
    let gone = false;
    got.blob.then((b) => b && !gone && setSrc(URL.createObjectURL(b)), () => {});
    onCleanup(() => { gone = true; got.stop(); if (src()) URL.revokeObjectURL(src()!); });
  }
  return (
    <span class="hit-still">
      <Show when={src()} fallback={props.file.mime.startsWith("video/") ? <Icon name="play" size={16} /> : <FileIcon name={props.file.name} size={16} />}>
        <img src={src()} alt="" />
      </Show>
    </span>
  );
}

/** A long text from a little before the first of the words. */
export function around(text: string, query: string): string {
  const at = Math.min(...query.split(/\s+/).filter(Boolean).map((w) => text.search(new RegExp(spelled(w, true), "iu"))).filter((i) => i >= 0));
  if (!(at > 60) || at === Infinity) return text;
  const from = text.lastIndexOf(" ", at - 30) + 1;
  return "…" + text.slice(from);
}

/** Two lines: a name with a few quiet words at its right, and the sentence that has what was looked for. (`said`: it is a chat's name, which
 *  may have one of the words. A short one would be marked in the middle of others.) */
export function FoundText(props: { title: string; when?: string; text?: string; query: string; said?: boolean }) {
  return (
    <span class="hit-lines">
      <span class="hit-line">
        <span class="hit-title"><Snippet text={props.title} query={props.said ? props.query.split(/\s+/).filter((w) => w.length > 3).join(" ") : props.query} raw /></span>
        {props.when && <span class="hit-when">{props.when}</span>}
      </span>
      {props.text && <span class="hit-snippet"><Snippet text={props.text} query={props.query} /></span>}
    </span>
  );
}
