// Turns persisted entries into render items: tool calls are paired with their
// results, and finished runs of consecutive tool calls collapse into a
// "N steps" group. Items keep a stable identity across recomputation so the
// list never re-renders rows that did not change.
import { createSignal, type Accessor, type Setter } from "solid-js";
import type { AssistantPart } from "../proto/AssistantPart";
import type { Entry } from "../proto/Entry";
import type { AssistantEntry, ToolResultEntry } from "./store";
import { isBoardTool, isQuestion } from "./boards";
import { isAnswerBookkeeping, makesNote, makesTask, toolPresentation } from "./tools";
import { argsObject } from "./tools";
import { isHarnessNote, isLegacyCheckAck, isProtocolEntry, trimAnswerText } from "./completion";
import rules from "./answer-rules.json";

export type UserEntry = Extract<Entry, { kind: "user" }>;
export type NoticeEntry = Extract<Entry, { kind: "notice" }>;
export type CompactionEntry = Extract<Entry, { kind: "compaction" }>;
export type ToolCallPart = Extract<AssistantPart, { type: "tool_call" }>;

/** Who "writes" when a chat goes on by itself (`job` `wake`, crates/core/src/engine/job_wakes.rs). */
export const WOKE = "job-wake";

export type StepItem =
  | { k: "thinking"; key: string; text: string; entry: AssistantEntry }
  | { k: "tool"; key: string; call: ToolCallPart; entry: AssistantEntry }
  /** Narration inside a message that goes on to call tools ("Let me check…"). */
  | { k: "narr"; prose?: boolean; key: string; text: string; entry: AssistantEntry };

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
  /** What happened to the chat itself, as its agent was told ("[Harness restarted] …"). */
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
  /** A note the agent wrote, or a scheduled task it made (`create`; a card, never folded either). */
  | { k: "note"; key: string; call: ToolCallPart; entry: AssistantEntry }
  /** A login or key the agent asked the person for (never folded either). */
  | { k: "login"; key: string; call: ToolCallPart; entry: AssistantEntry }
  /** A turn's footer; `check`: a completion check that found nothing left, folded in here. */
  | { k: "turn"; key: string; entry: AssistantEntry; first: number; check?: UserEntry }
  /**
   * A turn's work as one line (`DeriveOpts.fold`). The list goes on with `shown`, what stays in
   * view while folded (the answer, or while it runs its latest note; what it shared, what waits on
   * the user); opened, `body` (the turn as it was, `shown` included and in its place) takes their place.
   * `ms`: time the agent was busy; `from`..`to`: the entries it covers, `at`: when the last was written.
   * `live`: the turn is still running; `partial`: its start isn't loaded (its counts are only what is);
   * `asked`: its message came while the agent worked and has no answer yet: the next words are that;
   * `stopped`: the user stopped it, which its line says.
   */
  | FoldItem;

export type FoldItem = { k: "fold"; key: string; body: Item[]; shown: Item[]; ms: number; from: number; to: number; at: number; live?: true; partial?: true; asked?: true; stopped?: true | "restart" };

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
  private busy = false;
  private prefix: Item[] = [];
  private calls = new Set<string>();
  private prefixOrphans = new Set<string>();

  /** Whether call `id` stands in the entries read last. */
  has(id: string): boolean {
    return this.calls.has(id);
  }

  derive(entries: readonly Entry[], running: boolean, opts: DeriveOpts = {}, version = 0): Item[] {
    const options = JSON.stringify(opts);
    const reset = entries !== this.entries || version !== this.version || options !== this.options || entries.length < this.length || (this.length > 0 && entries[this.length - 1] !== this.last);
    if (reset) {
      this.calls.clear();
      this.busy = !!opts.headless;
    }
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
    // What is said to a working agent stays with the work it was said into.
    for (let i = reset ? 0 : this.length; i < entries.length; i++) {
      const e = entries[i];
      if (startsTurn(e) && !this.busy) from = i;
      this.busy = stillBusy(e, this.busy);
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

const atLeast0 = (ms: number) => Math.max(0, ms);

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

  // A call that failed is a step of the work, whatever it was meant to show.
  const failed = new Set<string>();
  const logins = new Set<string>();
  for (const e of entries) {
    if (e.kind !== "tool_result") continue;
    if (loginOf(e)) logins.add(e.call_id);
    else if (e.is_error) failed.add(e.call_id);
  }

  // Worked time of each turn (by the message that started it), for folded turns: the time from
  // the message, a tool call or a report to what came next, not idle time between the agent's runs
  // nor the time it waited for the person.
  const worked = new Map<Entry, Worked>();
  // A history that starts mid-turn: its first part is counted from its first entry.
  const head: Worked | null = opts.fold && opts.headless ? { ms: 0, last: -1, at: 0, index: 0, end: entries.length } : null;
  let seg: Worked | null = head, before: Worked | null = null;
  let busy = !!head;
  /** The agent has been at work in this turn: a message that comes now is said into that. (One right behind another, a moment later, was taken together with it.) */
  let begun = busy;
  let mark = entries[0]?.ts ?? 0;

  const raw: Item[] = [];
  // An HTML board is held back while its result is the newest entry (components/board/BoardCards.tsx):
  // the very next message may place it with a `visual` block. When that message opens with prose and
  // does not place it, that prose has been read by the time the board shows: the board's row comes
  // after it, so nothing already read is pushed down.
  let held: { row: Item; call: string; html: boolean; id?: string; done?: boolean }[] = [];
  /** Logins given on their card: its line says so (chat/SecretEntry.tsx), no notice says it again. */
  const given = new Set<string | undefined>();
  let turnFirst = -1, planning = false;
  /** The code block the reply before was cut off in. */
  let block = "";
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
    if (startsTurn(e)) planning = false;
    if (opts.fold) {
      if (startsTurn(e)) {
        // Read beside a running command it is written before that one's result.
        if (seg) {
          if (busy) seg.ms += atLeast0(e.ts - mark);
          seg.end = i;
        }
        before = seg;
        begun = busy && (begun || e.ts - mark > 1500);
        seg = { ms: 0, last: e.seq, at: e.ts, index: i, end: entries.length, aside: begun && e.kind === "user" && !e.author };
        worked.set(e, seg);
        busy = true;
      } else if (seg) {
        // (Nobody worked while the server was away.)
        if (busy && !cutOff(e)) seg.ms += atLeast0(e.ts - mark);
        // Only a step's result says so.
        const waited = (e as { details?: { waited_ms?: number } | null }).details?.waited_ms ?? 0;
        // The message that began this part may be what ended the wait.
        if (before) before.ms = atLeast0(before.ms - atLeast0(waited - seg.ms));
        seg.ms = atLeast0(seg.ms - waited);
        seg.last = e.seq;
        seg.at = e.ts;
        busy = stillBusy(e, busy);
        begun = true;
      }
      mark = e.ts;
    }
    if (e.kind !== "assistant" && e.kind !== "tool_result") held = [];
    switch (e.kind) {
      case "user": {
        // Old native histories may include ledger-only check/reply runs.
        if (isProtocolEntry(e)) {
          const quiet = quietCheckEnd(entries, i);
          // (Not drawn, but its mark ends the run: the next message finds the agent at rest.)
          for (; i + 1 < quiet; mark = entries[i].ts) busy = stillBusy(entries[++i], busy);
          break;
        }
        if (opts.collapseAll || startsTurn(e)) closeTurn();
        if (e.author?.startsWith("subagent:")) {
          const childId = e.author.slice("subagent:".length);
          raw.push(cache.get(`ur:${at(e)}`, () => ({ k: "report", key: `ur:${at(e)}`, entry: e, childId })));
        } else if (e.author === "goal") {
          raw.push(cache.get(`ug:${at(e)}`, () => ({ k: "goal", key: `ug:${at(e)}`, entry: e })));
        } else if (e.author === "harness") {
          if (tells(e)) raw.push(cache.get(`uh:${at(e)}`, () => ({ k: "harness", key: `uh:${at(e)}`, entry: e })));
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
        const prior = entries[i - 1];
        if (isProtocolEntry(e, prior)) break;
        const legacyAck = isLegacyCheckAck(prior, e);
        const author = e.author ?? opts.defaultAuthor;
        if (opts.speakers && author && author !== lastSpeaker) {
          // A new voice: close the previous speaker's turn and introduce this one.
          if (lastSpeaker) closeTurn();
          lastSpeaker = author;
          raw.push(cache.get(`sp:${at(e)}`, () => ({ k: "speaker", key: `sp:${at(e)}`, author, ts: e.ts, seq: e.seq })));
        }
        if (turnFirst < 0) turnFirst = e.seq;
        const waited = held;
        held = [];
        let after: Item[] = [];
        const opens = e.content.find((p) => p.type === "tool_call" || (p.type === "text" && !!trimAnswerText(p.text)));
        if (waited.length && opens?.type === "text" && !legacyAck) {
          const said = e.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
          const places = VISUAL_BLOCK.test(said);
          after = waited.filter((h) => h.done && !(places && (!h.id || said.includes(h.id)))).map((h) => h.row);
          for (const row of after) raw.splice(raw.lastIndexOf(row), 1);
        }
        const callsTools = e.content.some((p) => p.type === "tool_call");
        const onStep = planning && e.content.some(p => p.type === "tool_call" && !isAnswerBookkeeping(p.name));
        planning ||= hasPlan(e);
        let resume = goesOn(prior) ? block : "";
        block = "";
        e.content.forEach((p, i) => {
          if (p.type === "thinking") {
            // A run of reasoning parts reads as one block, keyed by its first part (some providers send
            // a part per summary, or empty ones that only carry hidden reasoning).
            if (continuesThinking(e.content, i)) return;
            const text = thinkingRun(e.content, i);
            if (!text) return;
            raw.push(cache.get(`th:${at(e)}:${i}`, () => ({ k: "thinking", key: `th:${at(e)}:${i}`, text, entry: e })));
          } else if (p.type === "text") {
            const text = resume ? readsOn(resume, p.text) : p.text;
            if (!trimAnswerText(text) || legacyAck) return;
            resume = "";
            if (e.stop === "length") block = openBlock(text);
            if (callsTools) {
              raw.push(cache.get(`t:${at(e)}:${i}`, () => ({ k: "narr", prose: visibleProse(p, onStep), key: `t:${at(e)}:${i}`, text, entry: e })));
            } else {
              raw.push(cache.get(`t:${at(e)}:${i}`, () => ({ k: "text", key: `t:${at(e)}:${i}`, text, entry: e })));
            }
            raw.push(...after.splice(0));
          } else if (failed.has(p.id) && !isQuestion(p.name, p.arguments)) {
            raw.push(cache.get(`c:${p.id}`, () => ({ k: "tool", key: `c:${p.id}`, call: p, entry: e }), e));
          } else if ((isBoardTool(p.name) && showsBoard(p.arguments)) || isQuestion(p.name, p.arguments) || (p.name === "browser" && argsObject(p.arguments)?.action === "show")) {
            const row = cache.get(`b:${p.id}`, (): Item => ({ k: "board", key: `b:${p.id}`, call: p, entry: e }));
            raw.push(row);
            if (isBoardTool(p.name)) held.push({ row, call: p.id, html: typeof argsObject(p.arguments)?.html === "string" });
          } else if (p.name === "share_file") {
            raw.push(cache.get(`f:${p.id}`, () => ({ k: "file", key: `f:${p.id}`, call: p, entry: e })));
          } else if (makesNote(p.name, p.arguments) || makesTask(p.name, p.arguments)) {
            raw.push(cache.get(`nt:${p.id}`, () => ({ k: "note", key: `nt:${p.id}`, call: p, entry: e })));
          } else if (logins.has(p.id)) {
            raw.push(cache.get(`l:${p.id}`, () => ({ k: "login", key: `l:${p.id}`, call: p, entry: e })));
          } else {
            raw.push(cache.get(`c:${p.id}`, () => ({ k: "tool", key: `c:${p.id}`, call: p, entry: e }), e));
          }
        });
        const next = entries[i + 1];
        if ((e.stop === "aborted" && !saysStopped(entries, i + 1)) || (e.stop === "length" && next?.kind !== "notice" && !goesOn(next)) || ((e.stop === "error" || e.error) && !saysFailed(entries, i + 1, e.error))) {
          raw.push(cache.get(`x:${at(e)}`, () => ({ k: "stop", key: `x:${at(e)}`, entry: e })));
        }
        lastAssistant = e;
        break;
      }
      case "tool_result": {
        const ask = loginOf(e);
        if (ask?.saved) given.add(ask.name);
        if (!calls.has(e.call_id) && !ask) raw.push(cache.get(`o:${at(e)}`, () => ({ k: "orphan", key: `o:${at(e)}`, entry: e })));
        // Held back only while its own result is the newest entry: a later result ends that.
        const board = held.find((h) => h.call === e.call_id);
        const made = (e.details as { board?: { id?: unknown; kind?: unknown } } | null | undefined)?.board;
        held = held.filter((h) => h === board || !h.done);
        if (board) {
          if (typeof made?.id === "string") board.id = made.id;
          // Also one shown again by its id, or made from a file the agent named.
          board.done = board.html || made?.kind === "html";
        }
        break;
      }
      case "compaction":
        raw.push(cache.get(`m:${at(e)}`, () => ({ k: "compaction", key: `m:${at(e)}`, entry: e })));
        break;
      case "notice":
        if (given.size && (e.text === "Saved securely in Tessera." || given.has(/^(?:Saved to Passwords & keys|Kept for this chat only): (\w+) \(/.exec(e.text)?.[1]))) break;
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
  const folded = opts.fold && !opts.collapseAll ? foldTurns(grouped, running, cache, worked, head, entries) : grouped;
  cache.end();
  return folded;
}

interface Worked {
  ms: number;
  index: number;
  end: number;
  /** Its message is the person's, sent while the agent worked. */
  aside?: boolean;
  /** The turn's last entry, and when it was written. */
  last: number;
  at: number;
}

/** A message that starts a turn (`TranscriptDeriver` starts its live suffix at the last one that found the agent at rest). */
export function startsTurn(e: Entry): boolean {
  return e.kind === "user" && !/^(?:subagent:|(?:harness|goal)$)/.test(e.author ?? "");
}

/** The note an answer cut off at the longest reply goes on after (engine.rs `go_on`). */
const goesOn = (e?: Entry) => isHarnessNote(e, "[Continue]");
/** Written for the agent, and news for the person too (Messages.tsx `noteWords`): the server restarted and it went on, files were put back. All else it is told stays between the two. */
const tells = (e: Entry) => isHarnessNote(e, "[Rewind]") || isHarnessNote(e, "[Harness restarted] The Tessera server restarted while you were working. This ");

const blockMark = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
/** The line that opened the code block a text ends in the middle of, or nothing. */
function openBlock(text: string): string {
  let open = "";
  for (const line of text.split("\n")) {
    const [, mark, info] = blockMark.exec(line) ?? [];
    if (!mark) continue;
    if (!open) open = line.trim();
    else if (!info.trim() && mark.startsWith(/^(?:`+|~+)/.exec(open)![0])) open = "";
  }
  return open;
}

/** The next piece of an answer cut off inside code `block`: code again, unless the model opened or closed the block itself. */
function readsOn(block: string, text: string): string {
  const end = text.indexOf("\n"), first = end < 0 ? text : text.slice(0, end);
  const [, mark, info] = blockMark.exec(first) ?? [];
  return !mark ? `${block}\n${text}` : info.trim() ? text : text.slice(first.length + 1);
}

/** The server ends a stopped turn with its own "Stopped." line (after the results of the calls it cut off). */
function saysStopped(entries: readonly Entry[], from: number): boolean {
  const e = afterResults(entries, from);
  return e?.kind === "notice" && e.level === "info" && e.text.trim() === "Stopped.";
}

/** Whether a notice after the reply says why it broke off (`error`: what the reply itself says of that). */
function saysFailed(entries: readonly Entry[], from: number, error?: string | null): boolean {
  const e = afterResults(entries, from);
  return e?.kind === "notice" && e.level === "error" && (!error || e.text.startsWith(error));
}

function afterResults(entries: readonly Entry[], from: number): Entry | undefined {
  while (entries[from]?.kind === "tool_result") from++;
  return entries[from];
}

/** Whether the agent is still at work after `e`: a call runs, a report or a note wakes it; its answer, the mark of a quiet check, Stop or an error ends its run. */
function stillBusy(e: Entry, busy: boolean): boolean {
  switch (e.kind) {
    case "assistant":
      return !e.error && e.stop !== "aborted" && e.stop !== "error" && (e.stop === "tool_use" || e.content.some((p) => p.type === "tool_call"));
    case "user":
      return e.author === "goal" ? busy : true;
    case "notice":
      return busy && e.level !== "error" && !cutOff(e) && !/^Stopped\.$|Send a message to continue\./.test(e.text.trim());
    default:
      return busy;
  }
}

/**
 * Notices about a key or login typed into the chat (read by components/chat/SecretNotice.tsx), and the
 * same notice once the user deleted that key (engine/security.rs `settle_card`: "Forgot NAME (what): …").
 */
const SECRET_NOTICE = /^(Saved to (Passwords & keys|Secrets & logins): |Kept for this chat only: |Save to Passwords & keys\? |Your message held the stored secret|Forgot \S+ \()/;

/** A login or key the agent asks the person for: what the server keeps of it with the call, never its value. */
export interface LoginAsk { name: string; title: string; reason?: string; kind: "login" | "token"; url?: string; saved?: boolean }
export const loginOf = (r: ToolResultEntry | undefined): LoginAsk | undefined =>
  r?.tool === "save_secret" && !r.is_error ? (r.details as { secret_entry?: LoginAsk } | null | undefined)?.secret_entry : undefined;

/** Those that wait, oldest first, by their call. One is given up when the person writes something after it. */
export function openLogins(entries: readonly Entry[]): string[] {
  const out: string[] = [];
  for (let i = entries.length; i--;) {
    const e = entries[i];
    if (e.kind === "user" && !e.author) break;
    const ask = e.kind === "tool_result" ? loginOf(e) : undefined;
    if (ask && !ask.saved) out.unshift((e as ToolResultEntry).call_id);
  }
  return out;
}

/** Stays in view in a folded turn wherever it is: what the agent made or shared, a login it asked for, the user's own goal. */
function pinned(it: Item): boolean {
  switch (it.k) {
    case "board":
    case "file":
    case "note":
    case "login":
    case "goal":
    case "speaker":
      return true;
    case "notice":
      return SECRET_NOTICE.test(it.entry.text);
    default:
      return false;
  }
}

/** The entry a row of work comes from (a steps group: its first step's). */
const entryOf = (it: Item): Entry | null => (it.k === "steps" ? it.items[0].entry : "entry" in it ? it.entry : null);
/** How the notice starts of a turn that a restart ended and nothing went on with (engine.rs): what helps follows. (Before 0.3.0 it was "Stopped".) */
export const CUT_OFF = /^(?:Cut off|Stopped) by a restart\.\s*/;
const cutOff = (e: Entry | null) => e?.kind === "notice" && CUT_OFF.test(e.text);
/** The person stopped the turn here. */
export const halted = (it: Item) => (it.k === "stop" && it.entry.stop === "aborted") || (it.k === "notice" && it.entry.text.trim() === "Stopped.");

const lastIndex = (items: readonly Item[], test: (it: Item) => boolean) => {
  for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return i;
  return -1;
};

/**
 * Each turn (a message and what followed it, up to the next message) keeps its answer, and everything
 * else it showed folds into one line before it. The turn still running folds the same way into a live
 * line, in the same place: when it ends the line just says it worked instead of working.
 */
function foldTurns(items: Item[], running: boolean, cache: ItemCache, worked: Map<Entry, Worked>, head: Worked | null, entries: readonly Entry[]): Item[] {
  // Built only once something folds.
  let out: Item[] | null = null;
  const starts = (it: Item) => it.k === "user" || it.k === "authored";
  let i = 0;
  // The rest of a turn whose message isn't loaded yet, named by the entry the loaded part starts with (its first
  // row changes its own name when steps are put together): once an older page comes in, that line is another
  // turn's, not this one's (keeping a reader's place relies on it).
  if (head && items.length && !starts(items[0])) {
    while (i < items.length && !starts(items[i])) i++;
    out = foldTurn(`@${itemSeq(items[0])}`, items.slice(0, i), head, cache, entries, running && i === items.length, true) ?? items.slice(0, i);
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
    const folded = info ? foldTurn(start.key, items.slice(i + 1, end), info, cache, entries, running && end === items.length) : null;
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

const isWords = (it: Item) => it.k === "text" || it.k === "narr";
const isStep = (it: Item) => it.k === "tool" || it.k === "orphan" || (it.k === "steps" && it.items.some((x) => x.k !== "thinking"));

/**
 * The answer to a message sent while the agent worked: its first words after that, with what they hand
 * over. Words that only announce a look ("Let me check the log.") give way to what it found, and the end
 * of the work stands below its line as in any turn.
 */
function answerTo(body: Item[]): Item[] {
  const words = body.filter(isWords) as Extract<Item, { k: "text" | "narr" }>[];
  const first = words.find((it) => !isWorkLeadIn(it.text)) ?? words.at(-1);
  if (!first) return [];
  const at = body.indexOf(first);
  if (body.slice(0, at).some(isStep) && !body.slice(at + 1).some(isWork)) return [];
  return body.filter((it) => entryOf(it) === first.entry && (isWords(it) || pinned(it)));
}

/**
 * Reports and notes stay in order inside the live turn. Only the answer survives outside
 * the finished fold, and what answered a message sent while it worked: that stays right under its
 * message all along. Never hide a share, request or warning to make room for it.
 */
function foldTurn(startKey: string, body: Item[], info: Worked, cache: ItemCache, entries: readonly Entry[], live = false, partial = false): Item[] | null {
  const answer = live ? null : new Set(answerParts(entries.slice(info.index, info.end)).map((p) => `${p.seq}:${p.index}`));
  const says = (it: Item) => (it.k === "text" || it.k === "narr") && (!answer || answer.has(`${it.entry.seq}:${it.key.slice(it.key.lastIndexOf(":") + 1)}`));
  const to = lastIndex(body, says);
  // What ended the turn: stopped, cut off, an error, and the notices around it ("The answer was
  // cut off at the model's output limit."): those after the work that came before it,
  // when it ended that way or without anything said. A stopped reply is often recorded after the notice
  // its Stop wrote, so its own parts aren't that work.
  const end = lastIndex(body, (it) => it.k === "stop" || (it.k === "notice" && it.entry.level === "error"));
  const cut = end >= 0 && body[end].k === "stop" ? (body[end] as Extract<Item, { k: "stop" }>).entry : null;
  const work = lastIndex(body, (it) => (isWork(it) || it.k === "text") && (!cut || entryOf(it) !== cut));
  const footer = lastIndex(body, (it) => it.k === "turn");
  // What it said in handing something over ("Here's the week:") stays above that, like a caption.
  const caption = (j: number) => body[j].k === "narr" && !!body[j + 1] && pinned(body[j + 1]) && entryOf(body[j]) === entryOf(body[j + 1]);
  // Still at work since it last said something (or before it said anything).
  const busy = live && (to < 0 || body.some((it, j) => j > to && isWork(it)));
  const keep = body.map((it, j) => {
    if (pinned(it) || caption(j)) return true;
    if (live && (it.k === "narr" || it.k === "text")) return false;
    if (says(it)) return true;
    if (busy) return j > work && (it.k === "stop" || (it.k === "notice" && it.entry.level === "error"));
    if (j === footer) return true;
    // After the answer only more work folds: a note, a report or a stop that came after it is news.
    if (to >= 0 && j > to) return !(isWork(it) || it.k === "turn" || it.k === "text" || it.k === "harness");
    if (j <= work) return false;
    return it.k === "stop" || (it.k === "notice" && (it.entry.level === "error" || end > work || to < 0));
  });
  const reply = info.aside ? answerTo(body) : [];
  if (!live && !body.some((it, j) => !keep[j] && it.k !== "turn" && !reply.includes(it))) return null;
  // Stopped or cut off, and nothing came after that: the line says so, no second one does.
  const halt = live ? -1 : lastIndex(body, (it) => halted(it) || cutOff(entryOf(it)));
  const stopped = halt >= 0 && !body.some((it, j) => j > halt && (isWork(it) || it.k === "text") && (entryOf(it) as Partial<AssistantEntry>).stop !== "aborted");
  // What belongs to the message rather than the work (who speaks, the user's goal, a key taken out of
  // the message) stays above the line; what the agent made comes below it, before the answer.
  let lead = 0;
  while (lead < body.length && keep[lead] && (body[lead].k === "speaker" || body[lead].k === "goal" || (body[lead].k === "notice" && SECRET_NOTICE.test((body[lead] as Extract<Item, { k: "notice" }>).entry.text)))) lead++;
  const rest = body.slice(lead).filter((it) => !reply.includes(it));
  const shown = body.filter((it, j) => j >= lead && keep[j] && !reply.includes(it) && !(stopped && halted(it)));
  const key = `fold:${startKey}`;
  const make = (): FoldItem => {
    const f: FoldItem = { k: "fold", key, body: rest, shown, ms: info.ms, from: rest.length ? itemSeq(rest[0]) : info.last + 1, to: info.last, at: info.at };
    if (live) f.live = true;
    if (partial) f.partial = true;
    if (live && info.aside && !body.some((it) => isWords(it) || isStep(it))) f.asked = true;
    if (stopped) f.stopped = halted(body[halt]) || "restart";
    return f;
  };
  return [...body.slice(0, lead), ...reply, cache.get(key, make), ...shown];
}

/** Restore the original sequence for a reader without plan grouping (including search). */
export function openFolds(items: readonly Item[], open: (key: string) => boolean): Item[] {
  const shown = new Set<Item>();
  for (const it of items) if (it.k === "fold" && open(it.key)) for (const row of it.shown) shown.add(row);
  const out: Item[] = [];
  for (const it of items) {
    if (shown.has(it)) continue;
    out.push(it);
    if (it.k === "fold" && open(it.key)) out.push(...it.body);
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

/** A message that places a board itself (as lib/mdstream.ts `hasVisualFence`). */
const VISUAL_BLOCK = /(?:```|~~~)[ \t]*visual[ \t]*[\r\n]/;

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

const lineBreak = new RegExp(`[${rules.lineBreak}]`);
const leadBreak = new RegExp(`[.!?\`:;${rules.lineBreak}]`);
const list = new RegExp(`^(?:[-+*]|[0-9]+[.)])[${rules.space}]`);
const tableRule = new RegExp(`^[-|:${rules.space}]+$`);
const fence = (line: string) => line.startsWith("```") || line.startsWith("~~~");
const structured = (raw: string) => raw.split(lineBreak).some(line => {
  const t = trimAnswerText(line);
  return t && (fence(t) || line.startsWith("\t") || line.startsWith("    ") || t.startsWith("•") || list.test(t) ||
    (t.includes("|") && (((t.startsWith("|") || t.endsWith("|")) && t.indexOf("|") !== t.lastIndexOf("|")) || tableRule.test(t))));
});

/** A few plain words (a closing line, a note between steps), not an answer that stands by itself. */
export function isBrief(text: string): boolean {
  return [...trimAnswerText(text)].length <= rules.briefTail && !structured(text);
}

/**
 * A paragraph or a substantial reply is written for the reader even if a call follows it. Decided by the
 * words alone, so the turn being watched and the one read from the saved history agree.
 */
export function visibleProse(p: { text: string }, onStep = false): boolean {
  // An ongoing step can have a long single-line note. Length alone is not
  // enough to promote it. A paragraph break or figure always is.
  return /\n\s*\n/.test(p.text) || (onStep ? structured(p.text) : !isBrief(p.text));
}

const hasPlan = (e: AssistantEntry) => e.content.some(p => p.type === "tool_call" &&
  (p.name === "TaskCreate" || (p.name === "task" && Array.isArray(argsObject(p.arguments)?.plan))));

export function isSaid(it: Item): boolean {
  return it.k === "text" || (it.k === "narr" && !!it.prose);
}

export function isWorkLeadIn(text: string): boolean {
  text = trimAnswerText(text).replace(/[.!?]$/, "");
  if (text.length > 2 * rules.maxLeadIn || [...text].length > rules.maxLeadIn || leadBreak.test(text)) return false;
  const lower = text.replaceAll(/[A-Z]/g, c => c.toLowerCase()).replaceAll("’", "'").replace(/^now /, "");
  return rules.leadIns.includes(lower) || (lower.startsWith(rules.numberedLead) && /^[0-9]+$/.test(lower.slice(rules.numberedLead.length))) || rules.planHeads.some(head => {
    if (!lower.startsWith(head)) return false;
    const rest = lower.slice(head.length);
    const comma = rest.indexOf(","), purpose = rest.slice(comma + 1);
    return rules.planActions.includes(rest.split(" ", 1)[0]) &&
      (comma < 0 || (purpose.startsWith(" so ") && !purpose.includes(","))) &&
      !rest.split(" ").some(word => rules.resultWords.includes(word));
  });
}

type AnswerPart = { seq: number; index: number; text: string };

// Only explicit progress headings count. A substantive earlier reply still belongs in the answer.
export const progressReport = (text: string) => /^\s*(?:#{1,4}\s+)?(?:\*\*)?(?:status(?: so far)?|progress(?: update| so far)?|interim (?:report|update))(?::|\*\*|\r?\n)/i.test(text);

/** The latest turn's answer, in order. Checked against proto's part identities. */
export function answerParts(entries: readonly Entry[], report = false): AnswerPart[] {
  const words: (AnswerPart & { raw: string; lead: boolean; ending: boolean; bookkeeping: boolean; repeat?: boolean })[] = [];
  let afterWork = 0, barrier = 0, previous = 0, previousEnd = 0, checked = false, planning = false;
  for (let i = entries.findLastIndex(startsTurn) + 1; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind === "user") {
      if (e.author?.startsWith("subagent:")) { barrier = afterWork = words.length; checked = false; }
      else if (e.author === "harness" && !isProtocolEntry(e)) checked = isHarnessNote(e, "[Check]");
    }
    if (e.kind !== "assistant" || isProtocolEntry(e) || isLegacyCheckAck(entries[i - 1], e)) continue;
    const start = words.length;
    const lastCall = e.content.findLastIndex(p => p.type === "tool_call");
    const ending = e.stop === "stop" && e.error == null && lastCall < 0;
    const lastReal = e.content.findLastIndex(p => p.type === "tool_call" && !isAnswerBookkeeping(p.name));
    const onStep = planning && lastReal >= 0;
    planning ||= hasPlan(e);
    e.content.forEach((p, index) => {
      if (index === lastReal) afterWork = words.length;
      if (p.type !== "text") return;
      const text = trimAnswerText(p.text);
      if (!text) return;
      const lead = isWorkLeadIn(text) || (lastCall > index && /^(reading|writing|checking|working)( the \w+)?( now)?[.…]?$/i.test(text));
      words.push({ seq: e.seq, index, text, raw: p.text, lead, ending: ending || visibleProse(p, onStep), bookkeeping: lead && lastReal < index && lastCall > index });
    });
    if (start < words.length) {
      if (checked && lastReal < 0 && previous >= afterWork && previousEnd - previous === words.length - start &&
          words.slice(previous, previousEnd).every((w, j) => w.raw === words[start + j].raw)) {
        for (let j = start; j < words.length; j++) words[j].repeat = true;
      } else {
        previous = start;
        previousEnd = words.length;
      }
    }
    checked = false;
  }
  // A report is read by the parent agent: the whole turn minus lead-ins, not what fits the chat view.
  if (report) return words.filter(w => !w.lead);
  const endStart = afterWork === words.length ? previous : afterWork;
  const earlier = (w: typeof words[number]) => !w.lead && !w.repeat;
  const laterAnswer = words.findLastIndex(earlier);
  const visibleTail = (w: typeof words[number], i: number) => !w.repeat && !(w.bookkeeping && i < laterAnswer);
  let hasTail = false, budget = rules.briefTail;
  for (let i = endStart; i < words.length; i++) {
    const w = words[i];
    if (!visibleTail(w, i)) continue;
    if (hasTail) budget--;
    for (const _ of w.text) if (--budget < 0) break;
    if (budget < 0 || structured(w.raw)) { hasTail = false; break; }
    hasTail = true;
  }
  let start = endStart;
  if (afterWork !== words.length && hasTail) {
    let messages = 0;
    for (let i = endStart - 1; i >= barrier; i--) {
      if (!earlier(words[i])) continue;
      if ((start === endStart || words[start].seq !== words[i].seq) && ++messages > 2) break;
      start = i;
    }
  }
  // A labelled interim report belongs to the timeline once a later answer arrives.
  // Other deliberate endings survive later work, even across a helper report.
  return words.filter((w, i) => i >= endStart ? visibleTail(w, i) : (w.ending || i >= start) && earlier(w) && !(laterAnswer >= endStart && progressReport(w.text)));
}

/** Nothing older is used if the newest kept message has no useful preview line. */
export function turnAnswerLine(entries: readonly Entry[]): string | undefined {
  const words = answerParts(entries), last = words.at(-1)?.seq;
  for (const w of words) if (w.seq === last) {
    const line = w.text.split(lineBreak).map(trimAnswerText).find(line => line && !fence(line) && !isWorkLeadIn(line));
    if (line) return line;
  }
}

/** Where entry `seq` stands, or would (entries stand in the order of their seq). */
export function indexOf(entries: readonly Entry[], seq: number): number {
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (entries[mid].seq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** What stays visible once a turn is folded (for "copy response"). Reads that turn only, however long the chat is. */
export function turnText(entries: readonly Entry[], fromSeq: number, toSeq: number): string {
  const span = entries.slice(indexOf(entries, fromSeq), indexOf(entries, toSeq + 1));
  // The pieces of one that was cut off are one text, whitespace and all.
  const cut = new Set(span.flatMap((e, i) => goesOn(span[i + 1]) ? [e.seq] : []));
  const whole = (p: AnswerPart) => { const t = (span.find((e) => e.seq === p.seq) as AssistantEntry).content[p.index]; return t.type === "text" ? t.text : ""; };
  let out = "", last = -1;
  for (const p of answerParts(span)) {
    const on = cut.has(last) && p.seq !== last;
    out += (on || !out ? "" : "\n\n") + (on || cut.has(p.seq) ? whole(p) : p.text);
    last = p.seq;
  }
  return trimAnswerText(out);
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

/** The reply being streamed is (so far) only the quiet answer to a completion check: nothing to show live. */
export function quietCheckOpen(entries: readonly Entry[]): boolean {
  const last = entries.at(-1);
  return last?.kind === "user" && isProtocolEntry(last);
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
    if (isProtocolEntry(e) || isLegacyCheckAck(entries[j - 1], e)) continue;
    for (const p of e.content) {
      if (p.type === "tool_call" && p.name !== "task") return -1;
      if (p.type === "text" && trimAnswerText(p.text)) return -1;
    }
  }
  return j;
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

export type WorkRow = { k: "work"; key: string; seq: number };
export type Row = Item | LiveRow | FoldRow | WorkRow;

/** What is streaming now: its identity, who speaks (when shown) and its parts. */
export interface LiveParts {
  /** The line this text stands above: the answer to a message sent while the agent worked. */
  before?: string;
  stream: object | null;
  speaker: string | null;
  /** `note`: a few words that may still be a note between two steps, not the answer. `report`: labelled as how far it is (`progressReport`). */
  parts: { index: number; type: AssistantPart["type"]; id?: string; note?: boolean; report?: boolean }[];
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

  merge(items: readonly (Item | WorkRow)[], now: LiveParts): Row[] {
    if (now.stream !== this.stream) {
      this.waiting = [...this.live.values()];
      this.live = new Map();
      this.stream = now.stream;
    }
    const out: Row[] = [];
    const keys = new Set<string>();
    for (const it of items) {
      keys.add(it.key);
      if (it.k === "work") { out.push(it); continue; }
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
    let at = now.before ? out.findLastIndex(r => r.key === now.before) : -1;
    for (const p of now.parts) add(p.type === "tool_call" ? "tool" : p.type, p.index, p.id || undefined, at < 0 || p.type !== "text" ? out.length : at++);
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

/** How many rows a box holds before the next one begins. */
const BOX = 60;
const same = <T>(a: readonly T[] | undefined, b: readonly T[]) => a?.length === b.length && b.every((x, i) => x === a[i]);

/**
 * The rows that "Show earlier" and a jump far back bring stand in boxes, so that a page out of view is skipped as a
 * whole (`.item-page` in chat.css): what a chat costs then doesn't grow with how much of it was opened. All that a chat
 * opens with, and what comes from then on, stands in none (`rest`). A row never changes its box: it would be drawn
 * anew, and what lives in it would start again. A box ends with what someone asked: under it no row is spaced by the
 * one before it. (Only a rewind into a box takes that away: under it the chat goes on 6 px lower until it is loaded again.)
 */
export class RowBoxes {
  /** The box of every row seen (0: none). The further back, the higher. */
  private box = new WeakMap<Row, number>();
  private last = 0;
  private was = new Map<number, Row[]>();

  /** The boxes with something in them, the oldest first, their rows and those without one: the same arrays for what didn't change. */
  split(rows: readonly Row[]): { boxes: number[]; rows: Map<number, Row[]>; rest: Row[] } {
    const known = rows.findIndex((r) => this.box.has(r)), now = new Map<number, Row[]>([[0, []]]);
    let at = 0, fresh = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      // What is new goes with the row after it, and before all that was there a box begins above every question.
      if (i >= known) at = Math.max(at, this.box.get(r) ?? 0);
      else if ((!fresh || now.get(at)!.length >= BOX) && (r.k === "user" || r.k === "authored")) at = fresh = ++this.last;
      this.box.set(r, at);
      let mine = now.get(at);
      if (!mine) now.set(at, (mine = []));
      mine.push(r);
    }
    for (const [k, all] of now) now.set(k, same(this.was.get(k), all.reverse()) ? this.was.get(k)! : all);
    this.was = now;
    return { boxes: [...now.keys()].filter(Boolean).reverse(), rows: now, rest: now.get(0)! };
  }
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
