import { unwrap } from "solid-js/store";
import { Icon } from "../icons";
import type { SessionState } from "../../lib/store";
import type { FoldItem, Item, ToolCallPart } from "../../lib/transcript";
import { quietTool, toolMeta } from "../../lib/tools";

type Note = { latest: boolean; readonly details: string };
export interface NotesView {
  key: string;
  earlier: number;
  expanded: boolean;
  skip?: ReadonlySet<string>;
  rail: (key: string, first: string | undefined, streaming: () => boolean, status: () => boolean, joins: () => boolean) => string | undefined;
  line: boolean;
  view: { get(key: string): Note | undefined };
}

export function EarlierNotes(props: { notes: NotesView; toggle: (key: string) => void }) {
  return (
    <button type="button" class="earlier-notes" aria-expanded={props.notes.expanded} onClick={() => props.toggle(props.notes.key)}>
      {props.notes.earlier} earlier {props.notes.earlier === 1 ? "note" : "notes"} <Icon name="chevronDown" size={11} />
    </button>
  );
}

const isText = (it: Item) => it.k === "narr" || it.k === "text";
const current: Note = { latest: true, details: "" };

/** A past note's range ends at the next text row. This only runs when the note is drawn. */
function pastNote(body: Item[], start: Item, end: Item, session: SessionState): Note {
  const calls: ToolCallPart[] = [];
  for (let i = body.indexOf(start) + 1; i < body.length && body[i] !== end; i++) {
    const it = body[i];
    if (it.k === "tool") calls.push(it.call);
    else if (it.k === "steps") for (const step of it.items) if (step.k === "tool") calls.push(step.call);
  }
  let caption: string | undefined;
  return {
    latest: false,
    get details() {
      if (caption !== undefined) return caption;
      const results = unwrap(session).results;
      const done = new Map<string, { verb: string; noun: string[]; n: number }>();
      let pending = false;
      for (const c of calls) {
        // If an older call is still pending, watch only that call, not each incoming step.
        const r = results[c.id] ?? session.results[c.id];
        if (!r) { pending = true; continue; }
        if (r.is_error || quietTool(c.name, c.arguments, r)) continue;
        const d = r.details as { exit_code?: number; stopped?: boolean; interrupted?: boolean; status?: string } | undefined;
        if (d?.interrupted || d?.stopped || d?.status === "stopped" || d?.exit_code) continue;
        const m = toolMeta(c.name);
        const verb = m.verb.toLowerCase();
        const key = verb + m.noun[0];
        const count = done.get(key);
        if (count) count.n++;
        else done.set(key, { verb, noun: m.noun, n: 1 });
      }
      const parts = [...done.values()].slice(0, 2).map(({ verb, noun, n }) => `${verb} ${n} ${noun[n === 1 ? 0 : 1]}`);
      if (done.size > 2) parts.push(`+${done.size - 2}`);
      const details = parts.join(" · ");
      if (!pending) caption = details;
      return details;
    },
  };
}

/** Tool-only appends leave the shown rows and their note ranges unchanged. Rewrites invalidate the cache. */
export class NoteWindow {
  private session?: SessionState;
  private version?: number;
  private fold?: FoldItem;
  private model?: NotesView;
  private captions = new WeakMap<Item, { end: Item; note: Note }>();

  update(fold: FoldItem, session: SessionState, expanded: boolean): NotesView {
    const version = session.entriesVersion;
    const sameTurn = this.session === session && this.version === version && this.fold?.key === fold.key;
    if (!sameTurn) this.captions = new WeakMap();
    const prior = this.fold?.shown;
    const shown = fold.shown;
    if (sameTurn && this.model?.expanded === expanded && prior?.length === shown.length && prior[0] === shown[0] && prior.at(-1) === shown.at(-1)) return this.model;
    this.session = session;
    this.version = version;
    this.fold = fold;
    const text = shown.filter(isText);
    const notes = text.filter((it) => it.k === "narr");
    const earlier = Math.max(0, notes.length - 4);
    const skip = earlier ? new Set(notes.slice(0, earlier).map((it) => it.key)) : undefined;
    const shownNotes = new Map((expanded ? notes : notes.slice(earlier)).map((it) => [it.key, it]));
    // Neighbours in the collapsed timeline, not in the underlying tool history. A page can
    // start halfway through the turn, so its first row never joins a row above the page.
    const drawn = expanded || !skip ? shown : shown.filter(it => !skip.has(it.key));
    const rails = new Map<string, string>();
    for (const [i, it] of drawn.entries()) {
      if (it.k !== "narr") continue;
      const current = it === text.at(-1) ? "current " : "";
      const next = drawn[i + 1]?.k === "narr" ? "next " : "";
      const joined = (i ? drawn[i - 1].k === "narr" : earlier > 0) ? "joined" : "";
      rails.set(it.key, current + next + joined);
    }
    return this.model = {
      key: `notes:${fold.key}`, earlier, expanded, skip,
      line: earlier > 0 || drawn[0]?.k === "narr",
      rail: (key, first, streaming, status, joins) => {
        let flags = rails.get(key);
        if (flags === undefined) return;
        if (first === key) flags = flags.replace("joined", "");
        if (flags.startsWith("current")) {
          if (status()) return flags.slice(8) + (joins() ? " next bright" : " bright");
          if (!streaming()) flags += " bright";
        }
        return flags;
      },
      view: { get: (key) => {
        const it = shownNotes.get(key);
        if (!it) return;
        const end = text[text.indexOf(it) + 1];
        if (!end) return current;
        const cached = this.captions.get(it);
        if (cached?.end === end) return cached.note;
        const note = pastNote(fold.body, it, end, session);
        this.captions.set(it, { end, note });
        return note;
      } },
    };
  }
}
