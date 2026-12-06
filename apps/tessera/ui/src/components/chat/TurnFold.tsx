import { Index, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { unwrap } from "solid-js/store";
import type { SessionState, ToolResultEntry } from "../../lib/store";
import type { FoldItem, Item, ToolCallPart } from "../../lib/transcript";
import { quietTool, toolPresentation } from "../../lib/tools";
import { fmtDuration, plural } from "../../lib/util";
import { Icon } from "../icons";
import { toolView } from "./ToolCard";
import "../../styles/turn-fold.css";

type Mark = "ok" | "error" | "running" | "approval" | "pending" | "preparing";

/**
 * A finished step's outcome never changes: kept per result, so a long running turn doesn't work out
 * every earlier step again with each new one (and doesn't watch them in the store either).
 */
const outcomes = new WeakMap<ToolResultEntry, Mark | null>();

/** What a folded turn did, counted from the rows it hides (the same steps its groups count). */
function foldStats(fold: FoldItem, s: SessionState) {
  const shown = new Set<Item>(fold.shown);
  const raw = unwrap(s);
  let steps = 0;
  let failed = 0;
  /** Each step's outcome in order, for the strip of squares (as a run of steps draws it). */
  const marks: Mark[] = [];
  let helpers = 0;
  let thoughts = 0;
  let thinkMs = 0;
  /** Anything else it hides: interim messages, notes, compactions… */
  let other = 0;
  const count = (m: Mark | null) => {
    if (!m) return;
    steps++;
    if (m === "error") failed++;
    marks.push(m);
  };
  const tool = (call: ToolCallPart) => {
    const result = raw.results[call.id];
    if (result) {
      let m = outcomes.get(result);
      if (m === undefined) {
        m = quietTool(call.name, call.arguments, result) ? null : toolView(raw, call.id, call.name, call.arguments).status === "error" ? "error" : "ok";
        outcomes.set(result, m);
      }
      return count(m);
    }
    // Not done yet: bookkeeping that will be quiet once done isn't counted while it runs either.
    if (fold.live && toolPresentation(call.name, call.arguments).housekeeping) return;
    const st = toolView(s, call.id, call.name, call.arguments).status;
    count(st === "error" ? "error" : st === "running" || st === "approval" ? st : fold.live ? "pending" : "ok");
  };
  const thought = (seq: number) => {
    thoughts++;
    thinkMs += raw.thinkMs[seq] ?? 0;
  };
  for (const it of fold.body) {
    if (shown.has(it)) continue;
    switch (it.k) {
      case "steps":
        for (const x of it.items) {
          if (x.k === "tool") tool(x.call);
          else if (x.k === "thinking") thought(x.entry.seq);
        }
        break;
      case "tool":
        tool(it.call);
        break;
      case "thinking":
        thought(it.entry.seq);
        break;
      case "report":
        helpers++;
        break;
      case "reports":
        helpers += it.items.length;
        break;
      case "turn":
        break;
      default:
        other++;
    }
  }
  return { steps, failed, helpers, thoughts, thinkMs, other, marks };
}

/** A quiet summary before the notes or answer. Opening it shows every step in place. */
export function TurnFold(props: { fold: FoldItem; noteLine?: boolean; session: SessionState; open: boolean; onToggle: () => void; onSeen: (inView: boolean) => void; hasStatus: boolean; foreground: boolean; children?: JSX.Element }) {
  const live = createMemo(() => !!props.fold.live);
  const stats = createMemo(() => foldStats(props.fold, props.session));
  /** While it runs: a call being written, and whether reasoning or a call is streaming into the line. */
  const streaming = createMemo(() => {
    const st = live() ? props.session.streaming : null;
    let calls = 0;
    let thinking = false;
    for (const p of st?.content ?? []) {
      if (p?.type === "tool_call") calls++;
      else if (p?.type === "thinking") thinking = true;
    }
    return { calls, thinking };
  });
  const marks = createMemo(() => {
    const n = Math.min(6, streaming().calls);
    return [...(n < 6 ? stats().marks.slice(n - 6) : []), ...Array<Mark>(n).fill("preparing")];
  });
  /** A running turn's line is drawn once there is something in it. */
  const empty = () => {
    if (!live()) return false;
    const { steps, helpers, thoughts, other } = stats();
    return !steps && !helpers && !thoughts && !other && !streaming().calls && !streaming().thinking && !props.hasStatus;
  };

  // Busy time so far: what the entries say up to the last one, then this device's clock since it
  // arrived (no clock of another device mixed in; at first sight, back to when it was written).
  const [now, setNow] = createSignal(Date.now());
  let since = Date.now();
  let lastTo = -1;
  const base = createMemo(() => {
    const f = props.fold;
    if (f.to !== lastTo) {
      since = lastTo < 0 ? Date.now() - Math.min(Math.max(0, Date.now() - f.at), 600_000) : Date.now();
      lastTo = f.to;
    }
    return f.ms;
  });
  const partial = createMemo(() => !!props.fold.partial);
  createEffect(() => {
    if (!live() || !props.foreground || partial()) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(t));
  });
  const ms = () => (live() ? base() + Math.max(0, now() - since) : props.fold.ms);

  // A turn whose start isn't loaded: how long it took isn't known, and its counts are at least what is.
  const summary = () => {
    const { steps, helpers, thoughts, thinkMs, other } = stats();
    const verb = live() ? "Working" : "Worked";
    if (partial()) return verb;
    // Only reasoning before the answer reads as thinking (once done); anything more is work.
    if (!live() && !steps && !helpers && !other && thoughts) return (thinkMs || ms()) >= 1000 ? `Thought for ${fmtDuration(thinkMs || ms())}` : "Thought";
    return ms() >= 1000 ? `${verb} for ${fmtDuration(ms())}` : verb;
  };
  const counts = () => {
    const { steps, helpers } = stats();
    const n = (k: number, one: string, many: string) => (partial() ? ` · ${k}+ ${many}` : ` · ${plural(k, one, many)}`);
    return (steps ? n(steps, "step", "steps") : "") + (helpers ? n(helpers, "helper", "helpers") : "");
  };

  // Whether the running turn's line can be seen: in view, open, or not drawn (then nothing is folded away).
  let el!: HTMLDivElement;
  const [inView, setInView] = createSignal(true);
  createEffect(() => {
    if (!live()) return;
    const io = new IntersectionObserver(([e]) => setInView(e.isIntersecting), { root: el.closest(".transcript") });
    io.observe(el);
    // Done (or gone): nothing of a running turn is folded away any more.
    onCleanup(() => {
      io.disconnect();
      props.onSeen(true);
    });
  });
  createEffect(() => {
    if (live()) props.onSeen(props.open || empty() || inView());
  });

  return (
    <div ref={el} class="item item-fold" classList={{ "note-line": props.noteLine }} hidden={empty()}>
      <div class="turn-fold" classList={{ open: props.open, live: live() }}>
        <button type="button" class="turn-fold-head" aria-expanded={props.open} onClick={() => props.onToggle()}>
          <Show when={marks().length}>
            <span class="steps-strip" aria-hidden="true">
              <Index each={marks()}>{(st) => <i class={`sq sq-${st()}`} />}</Index>
            </span>
          </Show>
          <span class="turn-fold-sum">
            {summary()}
            <span class="turn-fold-count">{counts()}</span>
          </span>
          <Show when={stats().failed}>
            <span class="turn-fold-sep">{" · "}</span>
            <span class="turn-fold-failed badge badge-err">{stats().failed} failed</span>
          </Show>
          <Icon name="chevronDown" size={13} class="chev" />
        </button>
      </div>
      {props.children}
    </div>
  );
}
