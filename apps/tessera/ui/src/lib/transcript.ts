// Turns persisted entries into render items: tool calls are paired with their
// results, and finished runs of consecutive tool calls collapse into a
// "N steps" group. Items keep a stable identity across recomputation so the
// list never re-renders rows that did not change.
import { createSignal, type Accessor, type Setter } from "solid-js";
import type { AssistantPart } from "../proto/AssistantPart";
import type { Entry } from "../proto/Entry";
import type { AssistantEntry, ToolResultEntry } from "./store";
import { isBoardTool } from "./boards";
import { makesNote, toolPresentation } from "./tools";
import { argsObject } from "./tools";
import { isCheckAck, isProtocolEntry } from "./completion";
export { isCheckAck, isProtocolEntry } from "./completion";

export type UserEntry = Extract<Entry, { kind: "user" }>;
export type NoticeEntry = Extract<Entry, { kind: "notice" }>;
export type CompactionEntry = Extract<Entry, { kind: "compaction" }>;
export type ToolCallPart = Extract<AssistantPart, { type: "tool_call" }>;

export type StepItem =
  | { k: "thinking"; key: string; text: string; entry: AssistantEntry }
  | { k: "tool"; key: string; call: ToolCallPart; entry: AssistantEntry }
  /** Narration inside a message that goes on to call tools ("Let me check…"). */
  | { k: "narr"; key: string; text: string; entry: AssistantEntry };

export type Item =
  | StepItem
  | { k: "user"; key: string; entry: UserEntry }
  /** Who speaks next (bot chats and channels): a bot id. */
  | { k: "speaker"; key: string; author: string; ts: number; seq: number }
  /** A message someone else wrote on the "user" side: a bot (DMs), another chat's agent, a job. */
  | { k: "authored"; key: string; entry: UserEntry; author: string }
  /** A background subagent's report, delivered into the parent chat. */
  | { k: "report"; key: string; entry: UserEntry; childId: string }
  /** "[The user set the goal…]" notes the server adds to the history. */
  | { k: "goal"; key: string; entry: UserEntry }
  /** What the harness itself told the agent ("[Completion check] …", "[Harness restarted] …"). */
  | { k: "harness"; key: string; entry: UserEntry }
  /** Several subagent reports in a row, as one group. */
  | { k: "reports"; key: string; items: { entry: UserEntry; childId: string }[] }
  | { k: "text"; key: string; text: string; entry: AssistantEntry }
  | { k: "steps"; key: string; items: StepItem[]; tools: string[] }
  | { k: "notice"; key: string; entry: NoticeEntry }
  | { k: "compaction"; key: string; entry: CompactionEntry }
  | { k: "stop"; key: string; entry: AssistantEntry }
  | { k: "orphan"; key: string; entry: ToolResultEntry }
  /** A whiteboard the agent showed (never folded into a steps group). */
  | { k: "board"; key: string; call: ToolCallPart; entry: AssistantEntry }
  /** A file the agent shared for download (`share_file`; never folded either). */
  | { k: "file"; key: string; call: ToolCallPart; entry: AssistantEntry }
  /** A note the agent wrote (`note` create; a card, never folded either). */
  | { k: "note"; key: string; call: ToolCallPart; entry: AssistantEntry }
  /** A turn's footer; `check`: a completion check that found nothing left, folded in here. */
  | { k: "turn"; key: string; entry: AssistantEntry; first: number; check?: UserEntry }
  /**
   * A turn's work as one line (`DeriveOpts.fold`). The list goes on with `shown`, what stays in
   * view while folded (the answer, or while it runs all the agent says; what it shared, what waits on
   * the user); opened, `body` (the turn as it was, `shown` included and in its place) takes their place.
   * `ms`: time the agent was busy; `from`..`to`: the entries it covers, `at`: when the last was written.
   * `live`: the turn is still running; `partial`: its start isn't loaded (its counts are only what is).
   */
  | FoldItem;

export type FoldItem = { k: "fold"; key: string; body: Item[]; shown: Item[]; ms: number; from: number; to: number; at: number; live?: true; partial?: true };

/**
 * An entry's identity for item keys. A rewind frees seqs that new entries
 * then reuse, so the seq alone could hand a new entry the old one's item.
 */
const at = (e: { seq: number; ts: number }) => `${e.seq}@${e.ts}`;

/** The first entry an item shows (what a rewind to before it removes). */
export function itemSeq(it: Item): number {
  switch (it.k) {
    case "speaker":
      return it.seq;
    case "steps":
      return itemSeq(it.items[0]);
    case "fold":
      return it.from;
    case "reports":
      return it.items[0].entry.seq;
    default:
      return it.entry.seq;
  }
}

/** Built from the same things (entries, parts, texts): the old item can stay. */
function sameItem(a: object, b: object): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => {
    const x = (a as Record<string, unknown>)[k];
    const y = (b as Record<string, unknown>)[k];
    if (x === y) return true;
    if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
    return x.every((v, i) => v === y[i] || (!!v && typeof v === "object" && !!y[i] && typeof y[i] === "object" && sameItem(v, y[i])));
  });
}

export class ItemCache {
  private map = new Map<string, Item>();
  private next = new Map<string, Item>();
  private fallback?: ItemCache;
  private sources = new WeakMap<Item, Entry>();
  /** Keep row identity when a finished turn moves from the live suffix into the cached prefix. */
  reuse(cache?: ItemCache) {
    this.fallback = cache;
  }
  begin() {
    this.next = new Map();
  }
  /** The item last made under `key`, unless what it was made from changed (an entry rewritten in place). */
  get<T extends Item>(key: string, make: () => T, source?: Entry): T {
    const old = (this.map.get(key) ?? this.fallback?.map.get(key)) as T | undefined;
    if (old && source && source === (this.sources.get(old) ?? this.fallback?.sources.get(old))) {
      this.next.set(key, old);
      this.sources.set(old, source);
      return old;
    }
    const fresh = make();
    const hit = old && sameItem(old, fresh) ? old : fresh;
    this.next.set(key, hit);
    if (source) this.sources.set(hit, source);
    return hit;
  }
  end() {
    this.map = this.next;
  }
}

export interface DeriveOpts {
  /** Show who is speaking (bot chats, channels). */
  speakers?: boolean;
  /** Speaker for assistant entries without an `author`. */
  defaultAuthor?: string;
  /** Collapse every finished run of tool calls, even a single one (channels). */
  collapseAll?: boolean;
  /**
   * Author of user entries without one, where the user can't write (bot DMs:
   * older servers left out who asked a bot when a plain chat's agent did).
   */
  userAuthor?: string;
  /** Fold each turn's work into one line before its answer; the running turn's line is live (`FoldItem.live`). */
  fold?: boolean;
  /**
   * The history starts mid-turn (older entries aren't loaded yet): what comes before the first message
   * folds too, as a turn whose start isn't known (`FoldItem.partial`).
   */
  headless?: boolean;
}

/** Finished turns do not change on every new tool call in the current turn. */
export class TranscriptDeriver {
  private prefixCache = new ItemCache();
  private tailCache = new ItemCache();
  private entries: readonly Entry[] | null = null;
  private version = -1;
  private length = 0;
  private last: Entry | undefined;
  private options = "";
  private from = 0;
  private prefix: Item[] = [];
  private calls = new Set<string>();
  private prefixOrphans = new Set<string>();

  derive(entries: readonly Entry[], running: boolean, opts: DeriveOpts = {}, version = 0): Item[] {
    const options = JSON.stringify(opts);
    const reset = entries !== this.entries || version !== this.version || options !== this.options || entries.length < this.length || (this.length > 0 && entries[this.length - 1] !== this.last);
    if (reset) this.calls.clear();
    let prefixChanged = false;
    for (let i = reset ? 0 : this.length; i < entries.length; i++) {
      const e = entries[i];
      if (e.kind === "assistant") for (const p of e.content) if (p.type === "tool_call") {
        this.calls.add(p.id);
        if (this.prefixOrphans.has(p.id)) prefixChanged = true;
      }
    }
    let from = reset ? 0 : this.from;
    // Bot messages start turns too. Completion checks stay with the answer they
    // check, and adjacent helper reports stay together for their grouped row.
    for (let i = reset ? 0 : this.length; i < entries.length; i++) {
      const e = entries[i];
      if (e.kind === "user" && !e.author?.startsWith("subagent:") && e.author !== "harness" && e.author !== "goal" && !isCompletionCheck(e)) from = i;
    }
    if (reset || prefixChanged || from !== this.from) {
      this.prefixCache.reuse(this.tailCache);
      this.prefix = from ? deriveItems(entries.slice(0, from), this.prefixCache, false, opts, this.calls) : [];
      this.prefixOrphans = new Set(this.prefix.flatMap((it) => it.k === "orphan" ? [it.entry.call_id] : []));
      this.prefixCache.reuse();
      this.from = from;
    }
    this.entries = entries;
    this.version = version;
    this.options = options;
    this.length = entries.length;
    this.last = entries.at(-1);
    this.tailCache.reuse(this.prefixCache);
    const tail = deriveItems(from ? entries.slice(from) : entries, this.tailCache, running, from && opts.headless ? { ...opts, headless: false } : opts, this.calls);
    return this.prefix.length ? this.prefix.concat(tail) : tail;
  }
}

/**
 * @param running whether the session is mid-turn (the trailing run of tool
 *   calls stays expanded while the agent is still working).
 */
export function deriveItems(entries: readonly Entry[], cache: ItemCache, running: boolean, opts: DeriveOpts = {}, knownCalls?: ReadonlySet<string>): Item[] {
  cache.begin();
  let lastSpeaker: string | null = null;
  const calls = knownCalls ?? new Set<string>();
  if (!knownCalls) for (const e of entries) {
    if (e.kind === "assistant") for (const p of e.content) if (p.type === "tool_call") (calls as Set<string>).add(p.id);
  }

  // Worked time of each turn (by the message that started it), for folded turns: the time from
  // the message, a tool call or a report to what came next, not idle time between the agent's runs.
  const worked = new Map<Entry, Worked>();
  // A history that starts mid-turn: its first part is counted from its first entry.
  const head: Worked | null = opts.fold && opts.headless ? { ms: 0, last: -1, at: 0 } : null;
  let seg: Worked | null = head;
  let busy = !!head;
  let mark = entries[0]?.ts ?? 0;

  const raw: Item[] = [];
  let turnFirst = -1;
  let lastAssistant: AssistantEntry | null = null;
  const closeTurn = (check?: UserEntry) => {
    if (lastAssistant) {
      const a = lastAssistant;
      const first = turnFirst;
      const key = `e:${at(a)}:${first}`;
      raw.push(cache.get(key, () => (check ? { k: "turn", key, entry: a, first, check } : { k: "turn", key, entry: a, first })));
    }
    lastAssistant = null;
    turnFirst = -1;
  };

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (opts.fold) {
      if (startsTurn(e)) {
        seg = { ms: 0, last: e.seq, at: e.ts };
        worked.set(e, seg);
        busy = true;
      } else if (seg) {
        if (busy) seg.ms += Math.max(0, e.ts - mark);
        seg.last = e.seq;
        seg.at = e.ts;
        busy = stillBusy(e, busy);
      }
      mark = e.ts;
    }
    switch (e.kind) {
      case "user": {
        // Old native histories may include ledger-only check/reply runs.
        const quiet = isCompletionCheck(e) ? quietCheckEnd(entries, i) : -1;
        if (quiet >= 0) {
          closeTurn();
          i = quiet - 1;
          break;
        }
        if (isProtocolEntry(e)) break;
        closeTurn();
        if (e.author?.startsWith("subagent:")) {
          const childId = e.author.slice("subagent:".length);
          raw.push(cache.get(`ur:${at(e)}`, () => ({ k: "report", key: `ur:${at(e)}`, entry: e, childId })));
        } else if (e.author === "goal") {
          raw.push(cache.get(`ug:${at(e)}`, () => ({ k: "goal", key: `ug:${at(e)}`, entry: e })));
        } else if (e.author === "harness") {
          raw.push(cache.get(`uh:${at(e)}`, () => ({ k: "harness", key: `uh:${at(e)}`, entry: e })));
        } else if (e.author || opts.userAuthor) {
          const author = (e.author || opts.userAuthor)!;
          lastSpeaker = author;
          raw.push(cache.get(`ua:${at(e)}`, () => ({ k: "authored", key: `ua:${at(e)}`, entry: e, author })));
        } else {
          lastSpeaker = null;
          raw.push(cache.get(`u:${at(e)}`, () => ({ k: "user", key: `u:${at(e)}`, entry: e })));
        }
        break;
      }
      case "assistant": {
        if (isProtocolEntry(e)) break;
        const author = e.author ?? opts.defaultAuthor;
        if (opts.speakers && author && author !== lastSpeaker) {
          // A new voice: close the previous speaker's turn and introduce this one.
          if (lastSpeaker) closeTurn();
          lastSpeaker = author;
          raw.push(cache.get(`sp:${at(e)}`, () => ({ k: "speaker", key: `sp:${at(e)}`, author, ts: e.ts, seq: e.seq })));
        }
        if (turnFirst < 0) turnFirst = e.seq;
        const callsTools = e.content.some((p) => p.type === "tool_call");
        e.content.forEach((p, i) => {
          if (p.type === "thinking") {
            // A run of reasoning parts reads as one block, keyed by its first part (some providers send
            // a part per summary, or empty ones that only carry hidden reasoning).
            if (continuesThinking(e.content, i)) return;
            const text = thinkingRun(e.content, i);
            if (!text) return;
            raw.push(cache.get(`th:${at(e)}:${i}`, () => ({ k: "thinking", key: `th:${at(e)}:${i}`, text, entry: e })));
          } else if (p.type === "text") {
            if (!p.text.trim() || isCheckAck(p.text)) return;
            if (callsTools) {
              raw.push(cache.get(`r:${at(e)}:${i}`, () => ({ k: "narr", key: `r:${at(e)}:${i}`, text: p.text, entry: e })));
            } else {
              raw.push(cache.get(`t:${at(e)}:${i}`, () => ({ k: "text", key: `t:${at(e)}:${i}`, text: p.text, entry: e })));
            }
          } else if (isBoardTool(p.name) && showsBoard(p.arguments)) {
            raw.push(cache.get(`b:${p.id}`, () => ({ k: "board", key: `b:${p.id}`, call: p, entry: e })));
          } else if (p.name === "share_file") {
            raw.push(cache.get(`f:${p.id}`, () => ({ k: "file", key: `f:${p.id}`, call: p, entry: e })));
          } else if (makesNote(p.name, p.arguments)) {
            raw.push(cache.get(`nt:${p.id}`, () => ({ k: "note", key: `nt:${p.id}`, call: p, entry: e })));
          } else {
            raw.push(cache.get(`c:${p.id}`, () => ({ k: "tool", key: `c:${p.id}`, call: p, entry: e }), e));
          }
        });
        if (e.stop === "aborted" || e.stop === "length" || e.stop === "error" || e.error) {
          raw.push(cache.get(`x:${at(e)}`, () => ({ k: "stop", key: `x:${at(e)}`, entry: e })));
        }
        lastAssistant = e;
        break;
      }
      case "tool_result":
        if (!calls.has(e.call_id)) raw.push(cache.get(`o:${at(e)}`, () => ({ k: "orphan", key: `o:${at(e)}`, entry: e })));
        break;
      case "compaction":
        raw.push(cache.get(`m:${at(e)}`, () => ({ k: "compaction", key: `m:${at(e)}`, entry: e })));
        break;
      case "notice":
        raw.push(cache.get(`n:${at(e)}`, () => ({ k: "notice", key: `n:${at(e)}`, entry: e })));
        break;
    }
  }
  if (!running) closeTurn();

  // Collapse finished runs of steps. What the agent said between its steps
  // ("narr") is never folded away: it splits the run and stays in view, so
  // text the reader saw doesn't vanish when a report, notice or the turn's
  // end closes the run.
  const out: Item[] = [];
  let buf: StepItem[] = [];
  const group = (seg: StepItem[]) => {
    const tools = seg.filter((b): b is Extract<StepItem, { k: "tool" }> => b.k === "tool");
    if (seg.length && (tools.length >= (opts.collapseAll ? 1 : 2) || tools.some((t) => toolPresentation(t.call.name, t.call.arguments).housekeeping))) {
      const key = `g:${seg[0].key}:${seg.length}`;
      out.push(cache.get(key, () => ({ k: "steps", key, items: seg, tools: tools.map((t) => t.call.name) })));
    } else out.push(...seg);
  };
  const flush = (finished: boolean) => {
    if (!finished) out.push(...buf);
    else {
      let seg: StepItem[] = [];
      for (const it of buf) {
        if (it.k !== "narr") {
          seg.push(it);
          continue;
        }
        group(seg);
        seg = [];
        out.push(it);
      }
      group(seg);
    }
    buf = [];
  };
  for (const it of raw) {
    // Secure entry must stay reachable, not hidden in a collapsed steps strip.
    if (it.k === "tool" && it.call.name === "save_secret" && argsObject(it.call.arguments)?.action !== "list") {
      flush(true);
      out.push(it);
      continue;
    }
    if (it.k === "thinking" || it.k === "tool" || it.k === "narr") {
      buf.push(it);
      continue;
    }
    // A turn footer does not break a run visually, but ends it.
    flush(true);
    out.push(it);
  }
  flush(!running);
  const grouped = groupReports(out, cache);
  const folded = opts.fold && !opts.collapseAll ? foldTurns(grouped, running, cache, worked, head) : grouped;
  cache.end();
  return folded;
}

interface Worked {
  ms: number;
  /** The turn's last entry, and when it was written. */
  last: number;
  at: number;
}

/** A message that starts a turn (the same ones `TranscriptDeriver` starts its live suffix at). */
export function startsTurn(e: Entry): boolean {
  return e.kind === "user" && !isProtocolEntry(e) && !e.author?.startsWith("subagent:") && e.author !== "harness" && e.author !== "goal" && !isCompletionCheck(e);
}

/** Whether the agent is still at work after `e`: a call runs, a report or a note wakes it; a reply without calls ends its run. */
function stillBusy(e: Entry, busy: boolean): boolean {
  switch (e.kind) {
    case "assistant":
      return !e.error && e.stop !== "aborted" && e.stop !== "error" && e.content.some((p) => p.type === "tool_call");
    case "user":
      return e.author === "goal" ? busy : true;
    default:
      return busy;
  }
}

/**
 * Notices about a key or login typed into the chat (read by components/chat/SecretNotice.tsx), and the
 * same notice once the user deleted that key (engine/security.rs `settle_card`: "Forgot NAME (what): …").
 */
const SECRET_NOTICE = /^(Saved to (Passwords & keys|Secrets & logins): |Kept for this chat only: |Save to Passwords & keys\? |Your message held the stored secret|Forgot \S+ \()/;

/** Stays in view in a folded turn wherever it is: what the agent made or shared, a secure entry, the user's own goal. */
function pinned(it: Item): boolean {
  switch (it.k) {
    case "board":
    case "file":
    case "note":
    case "goal":
    case "speaker":
      return true;
    case "tool":
      return it.call.name === "save_secret" && argsObject(it.call.arguments)?.action !== "list";
    case "notice":
      return SECRET_NOTICE.test(it.entry.text);
    default:
      return false;
  }
}

/** The entry a row of work comes from (a steps group: its first step's). */
const entryOf = (it: Item): Entry | null => (it.k === "steps" ? it.items[0].entry : "entry" in it ? it.entry : null);

const lastIndex = (items: readonly Item[], test: (it: Item) => boolean) => {
  for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return i;
  return -1;
};

/**
 * Each turn (a message and what followed it, up to the next message) keeps its answer, and everything
 * else it showed folds into one line before it. The turn still running folds the same way into a live
 * line, so when it ends nothing moves: the line just says it worked instead of working.
 */
function foldTurns(items: Item[], running: boolean, cache: ItemCache, worked: Map<Entry, Worked>, head: Worked | null): Item[] {
  // Built only once something folds.
  let out: Item[] | null = null;
  const starts = (it: Item) => it.k === "user" || it.k === "authored";
  let i = 0;
  // The rest of a turn whose message isn't loaded yet, named by where the loaded part starts: once an
  // older page comes in, that line is another turn's, not this one's (keeping a reader's place relies on it).
  if (head && items.length && !starts(items[0])) {
    while (i < items.length && !starts(items[i])) i++;
    out = foldTurn(items[0].key, items.slice(0, i), head, cache, running && i === items.length, true) ?? items.slice(0, i);
  }
  while (i < items.length) {
    const start = items[i];
    if (!starts(start)) {
      out?.push(start);
      i++;
      continue;
    }
    let end = i + 1;
    while (end < items.length && !starts(items[end])) end++;
    const info = worked.get((start as Extract<Item, { k: "user" | "authored" }>).entry);
    const folded = info ? foldTurn(start.key, items.slice(i + 1, end), info, cache, running && end === items.length) : null;
    if (folded) {
      out ??= items.slice(0, i);
      out.push(start, ...folded);
    } else if (out) for (let j = i; j < end; j++) out.push(items[j]);
    i = end;
  }
  return out ?? items;
}

/** Work a turn shows as it goes: reasoning, steps, what it said on the way. */
const isWork = (it: Item) => it.k === "thinking" || it.k === "tool" || it.k === "steps" || it.k === "narr" || it.k === "orphan";

/**
 * `live`: the turn is still running. Its line is there from the start (drawn once there is something
 * in it). Everything the agent says stays in view as it says it, and folds in only when the turn ends
 * (words the reader saw never vanish while it works); while it is at work after its latest words,
 * notes, reports and compactions fold too: only its words, what it made or shared, and what went wrong
 * after its work stay out.
 */
function foldTurn(startKey: string, body: Item[], info: Worked, cache: ItemCache, live = false, partial = false): Item[] | null {
  // The answer: the last message's text; with none, the last thing the agent said.
  let to = lastIndex(body, (it) => it.k === "text");
  if (to < 0) to = lastIndex(body, (it) => it.k === "narr");
  let from = to;
  if (to >= 0) {
    const of = (body[to] as Extract<Item, { k: "text" | "narr" }>).entry;
    while (from > 0) {
      const it = body[from - 1];
      if ((it.k !== "text" && it.k !== "narr") || it.entry !== of) break;
      from--;
    }
  }
  // What ended the turn: stopped, cut off, an error, and the notices around it ("Stopping this chat,
  // including 1 helper…", "… isn't answering, retrying"): those after the work that came before it,
  // when it ended that way or without anything said. A stopped reply is often recorded after the notice
  // its Stop wrote, so its own parts aren't that work.
  const end = lastIndex(body, (it) => it.k === "stop" || (it.k === "notice" && it.entry.level === "error"));
  const cut = end >= 0 && body[end].k === "stop" ? (body[end] as Extract<Item, { k: "stop" }>).entry : null;
  const work = lastIndex(body, (it) => (isWork(it) || it.k === "text") && (!cut || entryOf(it) !== cut));
  const footer = lastIndex(body, (it) => it.k === "turn");
  // Still at work since it last said something (or before it said anything).
  const busy = live && (to < 0 || body.some((it, j) => j > to && isWork(it)));
  const keep = body.map((it, j) => {
    // What it says (the answer's parts are its last message's text): all of it while it runs.
    if (pinned(it) || ((it.k === "text" || it.k === "narr") && (live || (j >= from && j <= to)))) return true;
    if (busy) return j > work && (it.k === "stop" || (it.k === "notice" && it.entry.level === "error"));
    if (j === footer) return true;
    // After the answer only more work folds: a note, a report or a stop that came after it is news.
    if (to >= 0 && j > to) return !(isWork(it) || it.k === "turn");
    if (j <= work) return false;
    return it.k === "stop" || (it.k === "notice" && (it.entry.level === "error" || end > work || to < 0));
  });
  if (!live && !body.some((it, j) => !keep[j] && it.k !== "turn")) return null;
  // What belongs to the message rather than the work (who speaks, the user's goal, a key taken out of
  // the message) stays above the line; what the agent made comes below it, before the answer.
  let lead = 0;
  while (lead < body.length && keep[lead] && (to < 0 || lead < from) && (body[lead].k === "speaker" || body[lead].k === "goal" || (body[lead].k === "notice" && SECRET_NOTICE.test((body[lead] as Extract<Item, { k: "notice" }>).entry.text)))) lead++;
  const rest = body.slice(lead);
  const shown = rest.filter((_, j) => keep[lead + j]);
  const key = `fold:${startKey}`;
  const make = (): FoldItem => {
    const f: FoldItem = { k: "fold", key, body: rest, shown, ms: info.ms, from: rest.length ? itemSeq(rest[0]) : info.last + 1, to: info.last, at: info.at };
    if (live) f.live = true;
    if (partial) f.partial = true;
    return f;
  };
  return [...body.slice(0, lead), cache.get(key, make), ...shown];
}

/** The rows to show: each opened fold's turn in place of what it keeps in view, after its line. */
export function openFolds(items: readonly Item[], open: (key: string) => boolean): Item[] {
  if (!items.some((it) => it.k === "fold" && open(it.key))) return items as Item[];
  const out: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    out.push(it);
    if (it.k !== "fold" || !open(it.key)) continue;
    out.push(...it.body);
    // Its shown rows come right after it (a page may start among them, never before the line).
    let j = 0;
    while (j < it.shown.length && items[i + 1] === it.shown[j]) {
      i++;
      j++;
    }
  }
  return out;
}

/** The folded turn that covers entry `seq`, if any. */
export function foldAt(items: readonly Item[], seq: number): FoldItem | null {
  for (const it of items) if (it.k === "fold" && it.from <= seq && seq <= it.to) return it;
  return null;
}

type Parts = readonly (AssistantPart | null | undefined)[];
/**
 * Nothing to show between reasoning parts: an empty text part (a model's
 * output item with no text, kept so later parts keep their numbers), or a
 * part a stream hasn't filled in. Reasoning on both sides is one run.
 */
const blank = (p: AssistantPart | null | undefined) => !p || (p.type === "text" && !p.text.trim());

/** Whether part `i` carries on a run of reasoning (the nearest part before it with anything in it is reasoning). */
export function continuesThinking(content: Parts, i: number): boolean {
  for (let j = i - 1; j >= 0; j--) if (!blank(content[j])) return content[j]!.type === "thinking";
  return false;
}

/** The text of the run of reasoning parts starting at `from`, empty parts left out. */
export function thinkingRun(content: Parts, from: number): string {
  const texts: string[] = [];
  for (let j = from; j < content.length; j++) {
    const p = content[j];
    if (blank(p)) continue;
    if (p!.type !== "thinking") break;
    const t = (p as Extract<AssistantPart, { type: "thinking" }>).text.trim();
    if (t) texts.push(t);
  }
  return texts.join("\n\n");
}

/** `whiteboard` calls that put a board up (not list/delete). */
function showsBoard(args: unknown): boolean {
  const a = argsObject(args);
  const action = typeof a?.action === "string" ? a.action : "show";
  return action === "show" || action === "ask";
}

/** Three or more reports in a row (a swarm finishing) collapse into one group. */
const REPORT_GROUP = 3;
function groupReports(items: Item[], cache: ItemCache): Item[] {
  const out: Item[] = [];
  let run: Extract<Item, { k: "report" }>[] = [];
  const flush = () => {
    if (run.length >= REPORT_GROUP) {
      const key = `rg:${run[0].key}:${run.length}`;
      const group = run.map((r) => ({ entry: r.entry, childId: r.childId }));
      out.push(cache.get(key, () => ({ k: "reports", key, items: group })));
    } else out.push(...run);
    run = [];
  };
  for (const it of items) {
    if (it.k === "report") {
      run.push(it);
      continue;
    }
    flush();
    out.push(it);
  }
  flush();
  return out;
}

/** All assistant text of a turn (for "copy response"). */
export function turnText(entries: readonly Entry[], fromSeq: number, toSeq: number): string {
  const out: string[] = [];
  for (const e of entries) {
    if (e.seq < fromSeq || e.seq > toSeq || e.kind !== "assistant" || isProtocolEntry(e)) continue;
    for (const p of e.content) if (p.type === "text" && p.text.trim() && !isCheckAck(p.text)) out.push(p.text.trim());
  }
  return out.join("\n\n");
}

export interface Report {
  name: string;
  steps: number | null;
  took: string | null;
  sessionId: string | null;
  body: string;
}

/**
 * A subagent report: `[Report from subagent "name" · 7 steps · 2 min ·
 * session ses_…]` followed by the report itself.
 */
export function parseReport(text: string): Report {
  const m = /^\[Report from subagent "([^"]*)"([^\]]*)\]\s*/.exec(text);
  if (!m) return { name: "Subagent", steps: null, took: null, sessionId: null, body: text };
  const meta = m[2].split("·").map((x) => x.trim()).filter(Boolean);
  let steps: number | null = null;
  let took: string | null = null;
  let sessionId: string | null = null;
  for (const part of meta) {
    const st = /^(\d+) steps?$/.exec(part);
    if (st) steps = Number(st[1]);
    else if (part.startsWith("session ")) sessionId = part.slice(8).trim();
    else if (/^\d+\s*(s|min|h)$/.test(part)) took = part;
  }
  return { name: m[1] || "Subagent", steps, took, sessionId, body: text.slice(m[0].length) };
}

export interface BotReply {
  handle: string;
  took: string | null;
  /** The bot's conversation, where it did the work. */
  sessionId: string | null;
  body: string;
}

/**
 * "[Reply from @orion · 4 min · session s1]\n\n…": a bot's reply to work this chat handed it in the
 * background (engine/handoffs.rs `reply_header`), delivered as a message from that bot. Null for anything else.
 */
export function parseBotReply(text: string): BotReply | null {
  const m = /^\[Reply from @([^\s·\]]+)([^\]]*)\]\s*/.exec(text);
  if (!m) return null;
  let took: string | null = null;
  let sessionId: string | null = null;
  for (const part of m[2].split("·").map((x) => x.trim()).filter(Boolean)) {
    if (part.startsWith("session ")) sessionId = part.slice(8).trim();
    else if (/^\d+\s*(s|min|h)\b/.test(part)) took = part;
  }
  return { handle: m[1], took, sessionId, body: text.slice(m[0].length) };
}

/** A delivered bot reply that says there is no answer (stopped, cut off, failed). */
export const NO_BOT_ANSWER = /^@\S+ (was stopped before it replied|was cut off by a server restart|did not reply|was removed before it replied)/;

/** "[Completion check] …": the harness's question before a turn ends (tools/meta.rs `completion_note`). */
export function isCompletionCheck(e: Entry): e is UserEntry {
  if (e.kind !== "user" || e.author !== "harness") return false;
  const first = e.content.find((p) => p.type === "text");
  return !!first && first.type === "text" && /^\s*\[Completion check\]/.test(first.text);
}



/** The reply being streamed is (so far) only the quiet answer to a completion check: nothing to show live. */
export function quietCheckOpen(entries: readonly Entry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "user") return isCompletionCheck(e) && quietCheckEnd(entries, i) === entries.length;
  }
  return false;
}

/**
 * Where the reply to the completion check at `i` ends (the next message), when it is only
 * ledger updates and a bare ✓ (or nothing yet); -1 when the agent did more or said more.
 */
export function quietCheckEnd(entries: readonly Entry[], i: number): number {
  let j = i + 1;
  for (; j < entries.length; j++) {
    const e = entries[j];
    if (e.kind === "tool_result") continue;
    if (e.kind !== "assistant") break;
    if (e.error || e.stop === "aborted" || e.stop === "length" || e.stop === "error") return -1;
    for (const p of e.content) {
      if (p.type === "tool_call" && p.name !== "task") return -1;
      if (p.type === "text" && p.text.trim() && !isCheckAck(p.text)) return -1;
    }
  }
  return j;
}

/** A harness note: `[Label] text` → its label and the rest. */
export function harnessNote(text: string): { label: string; body: string } {
  const m = /^\s*\[([^\]\n]{1,60})\]\s*([\s\S]*)$/.exec(text);
  return m ? { label: m[1].trim(), body: m[2].trim() } : { label: "Note from Tessera", body: text.trim() };
}

/** The goal text of a "[The user set the goal for this session]" note (null when it was cleared). */
export function goalNote(text: string): string | null {
  const m = /^\[The user set the goal for this session\]\s*([\s\S]*)$/.exec(text);
  return m ? m[1].trim() : null;
}

// ── the reply being streamed, as rows of the transcript ──────────────────

/**
 * A part of the reply being streamed (or the bot about to speak), shown as a
 * row of the transcript like any item. When the reply is committed the row
 * stays where it is and shows the committed item instead: the same DOM, so
 * nothing is rendered again, laid out again or moved (and a selection in it,
 * an open reasoning block or tool card stay as they are).
 */
export interface LiveRow {
  k: "live";
  key: string;
  part: "speaker" | "thinking" | "text" | "tool";
  /** The part's index in the streamed message (the same in the committed entry's content). */
  index: number;
  /** A tool call's id, once known. */
  callId?: string;
  /** The committed item it shows now, once there is one. */
  item: Accessor<Item | null>;
  setItem: Setter<Item | null>;
}

/**
 * A turn's line as a row: one row (and one DOM node) for as long as the turn lasts, showing its latest
 * fold. Every step of a running turn makes a new fold item; the row stays and only its words change, and
 * when the turn ends the same row becomes the finished line.
 */
export interface FoldRow {
  k: "foldrow";
  key: string;
  fold: Accessor<FoldItem>;
  setFold: Setter<FoldItem>;
}

export type Row = Item | LiveRow | FoldRow;

/** What is streaming now: its identity, who speaks (when shown) and its parts. */
export interface LiveParts {
  stream: object | null;
  speaker: string | null;
  parts: { index: number; type: AssistantPart["type"]; id?: string }[];
}

let liveSeq = 0;

/** The transcript's rows: committed items, then the parts being streamed (see `LiveRow`). */
export class LiveRows {
  private stream: object | null = null;
  /** The current stream's rows, by part and index. */
  private live = new Map<string, LiveRow>();
  /** Rows of a stream that just ended, waiting for their committed items (one pass only). */
  private waiting: LiveRow[] = [];
  /** Committed item key → the row that showed it live (and still shows it). */
  private shown = new Map<string, LiveRow>();
  /** Item keys present last time: only new items can take over a row. */
  private seen = new Set<string>();
  /** Each turn's line, by its fold key. */
  private folds = new Map<string, FoldRow>();

  merge(items: readonly Item[], now: LiveParts): Row[] {
    if (now.stream !== this.stream) {
      this.waiting = [...this.live.values()];
      this.live = new Map();
      this.stream = now.stream;
    }
    const out: Row[] = [];
    const keys = new Set<string>();
    for (const it of items) {
      keys.add(it.key);
      if (it.k === "fold") {
        let row = this.folds.get(it.key);
        if (!row) {
          const [fold, setFold] = createSignal<FoldItem>(it);
          row = { k: "foldrow", key: it.key, fold, setFold };
          this.folds.set(it.key, row);
        } else if (row.fold() !== it) row.setFold(it);
        out.push(row);
        continue;
      }
      let row = this.shown.get(it.key);
      if (!row && this.waiting.length && !this.seen.has(it.key)) {
        const i = this.waiting.findIndex((r) => takes(r, it));
        if (i >= 0) {
          row = this.waiting.splice(i, 1)[0];
          this.shown.set(it.key, row);
        }
      }
      if (row) {
        if (row.item() !== it) row.setItem(it);
        out.push(row);
      } else out.push(it);
    }
    for (const k of this.shown.keys()) if (!keys.has(k)) this.shown.delete(k);
    for (const k of this.folds.keys()) if (!keys.has(k)) this.folds.delete(k);
    this.seen = keys;
    this.waiting = [];
    if (!now.stream) return out;
    const next = new Map<string, LiveRow>();
    const add = (part: LiveRow["part"], index: number, callId?: string, at = out.length) => {
      const id = `${part}:${index}`;
      let row = this.live.get(id);
      if (!row) {
        const [item, setItem] = createSignal<Item | null>(null);
        row = { k: "live", key: `live:${++liveSeq}`, part, index, item, setItem };
      }
      if (callId) row.callId = callId;
      next.set(id, row);
      out.splice(at, 0, row);
    };
    // Who speaks first in a running turn goes above its line, where the committed speaker will be.
    if (now.speaker) {
      let line = out.length;
      for (let i = out.length - 1; i >= 0; i--) {
        const r = out[i];
        if (r.k === "user" || r.k === "authored") break;
        if (r.k === "foldrow" && r.fold().live && !r.fold().body.length) line = i;
      }
      add("speaker", -1, undefined, line);
    }
    for (const p of now.parts) add(p.type === "tool_call" ? "tool" : p.type, p.index, p.id || undefined);
    this.live = next;
    return out;
  }
}

/**
 * How to get from the rows drawn to the next ones without moving a row that stays. Solid's list
 * diff takes a staying row out of the page and puts it back when rows are added on both sides of
 * it, or added before it while rows after it go (a finished turn folding into its line does that),
 * and a row taken out loses what lives in it: a visual's frame loads its page again, inner scroll
 * positions reset. So: first the rows that go, then each run of new rows, every step adding or
 * taking away in one place only. One step (`[next]`) when that is all there is.
 */
export function drawSteps<T>(prev: readonly T[], next: readonly T[]): T[][] {
  const was = new Set(prev);
  const run = new Map<T, number>();
  let runs = 0;
  for (let i = 0; i < next.length; i++) if (!was.has(next[i])) run.set(next[i], i > 0 && run.has(next[i - 1]) ? runs - 1 : runs++);
  const stays = next.length - run.size;
  const removes = stays < prev.length;
  if (runs + (removes ? 1 : 0) <= 1) return [next as T[]];
  const steps: T[][] = removes ? [next.filter((r) => was.has(r))] : [];
  for (let k = 0; k < runs; k++) steps.push(next.filter((r) => was.has(r) || run.get(r)! <= k));
  return steps;
}

/** Whether committed item `it` is what live row `r` was showing. */
function takes(r: LiveRow, it: Item): boolean {
  const index = () => Number(it.key.slice(it.key.lastIndexOf(":") + 1));
  switch (it.k) {
    case "speaker":
      return r.part === "speaker";
    case "thinking":
      return r.part === "thinking" && r.index === index();
    case "text":
    case "narr":
      return r.part === "text" && r.index === index();
    case "tool":
      return r.part === "tool" && !!r.callId && r.callId === it.call.id;
    default:
      return false;
  }
}
