import { Show, createMemo, onMount, type JSX } from "solid-js";
import { unwrap } from "solid-js/store";
import { isQuestion } from "../../lib/boards";
import { plainText, type SessionState, type ToolResultEntry } from "../../lib/store";
import type { FoldItem, Item, ToolCallPart } from "../../lib/transcript";
import { notRun, quietTool, toolPresentation } from "../../lib/tools";
import { turnWords, type Activity, type Did } from "../../lib/turnState";
import type { GoalStatus } from "../../lib/goal";
import { Icon, Tessellate } from "../icons";
import { toolView } from "./ToolCard";
import "../../styles/turn-fold.css";

type Mark = "ok" | "changed" | "denied";

/**
 * A finished step's outcome never changes: kept per result, so a long running turn doesn't work out
 * every earlier step again with each new one (and doesn't watch them in the store either).
 */
const outcomes = new WeakMap<ToolResultEntry, Mark | null>();

/** What came of a call that worked out: the file it changed, on this computer or another. A scratch file is nobody's result. */
function changed(call: ToolCallPart): string | undefined {
  const { kind, args } = toolPresentation(call.name, call.arguments);
  const { path, action, machine } = (args ?? {}) as Record<string, unknown>;
  if (typeof path !== "string" || /^\/(var\/)?tmp\//.test(path)) return;
  if (kind === "edit" || kind === "write") return path;
  if (kind === "machines" && (action === "edit" || action === "write")) return `${machine}/${path}`;
}

/** What a folded turn did, counted from the rows it hides (the same steps its groups count), and what came out of it. `over`: only what is done. */
function foldStats(fold: FoldItem, s: SessionState, over: boolean): Did {
  const shown = new Set<Item>(fold.shown);
  const raw = unwrap(s);
  const files = new Set<string>(), shared = new Set<string>(), notes = new Set<string>(), pictures = new Set<string>(), questions = new Set<string>();
  const did = { steps: 0, denied: 0, helpers: 0, thoughts: 0, other: 0, changed: files, shared, notes, pictures, questions };
  const count = (m: Mark | null) => {
    if (!m) return;
    did.steps++;
    if (m === "denied") did.denied++;
  };
  const tool = (call: ToolCallPart) => {
    const result = raw.results[call.id];
    if (result) {
      let m = outcomes.get(result);
      if (m === undefined) {
        const { status } = toolView(raw, call.id, call.name, call.arguments);
        m = quietTool(call.name, call.arguments, result) ? null
          // (A file that was like that already hasn't changed, and one nobody may touch neither.)
          : status === "ok" && !(result.details as { unchanged?: boolean } | undefined)?.unchanged ? "changed"
          : status === "refused" && notRun(plainText(result.content)) === "You said no" ? "denied" : "ok";
        outcomes.set(result, m);
      }
      const file = m === "changed" && changed(call);
      if (file) files.add(file);
      return count(m);
    }
    // Not done yet: bookkeeping that will be quiet once done isn't counted while it runs either.
    if (fold.live && (over || toolPresentation(call.name, call.arguments).housekeeping)) return;
    count("ok");
  };
  for (const it of fold.body) {
    // What it made for the person stands on the page itself, and its line says that there is some.
    if (it.k === "board" || it.k === "file" || it.k === "note") {
      const r = raw.results[it.call.id];
      const d = r?.details as { board?: { id?: string }; board_id?: string; file?: { name?: string; mime?: string }; note?: { id?: string } } | undefined;
      if (r && !r.is_error) {
        if (it.k === "note") { if (/^note$/i.test(it.call.name)) notes.add(d?.note?.id ?? it.key); }
        // (A question to the person stands there like a visual, and is none.)
        else if (it.k === "board" && isQuestion(it.call.name, it.call.arguments)) questions.add(it.key);
        else if (it.k === "board" || d?.file?.mime?.startsWith("image/")) pictures.add(d?.board?.id ?? d?.board_id ?? it.key);
        else shared.add(d?.file?.name ?? it.key);
      }
    }
    if (shown.has(it)) continue;
    switch (it.k) {
      case "steps":
        for (const x of it.items) {
          if (x.k === "tool") tool(x.call);
          else if (x.k === "thinking") did.thoughts++;
        }
        break;
      case "tool":
        tool(it.call);
        break;
      case "thinking":
        did.thoughts++;
        break;
      case "report":
        did.helpers++;
        break;
      case "reports":
        did.helpers += it.items.length;
        break;
      case "turn":
        break;
      default:
        did.other++;
    }
  }
  return did;
}

export interface WorkProps {
  fold: FoldItem;
  session: SessionState;
  goal?: GoalStatus;
  /** It has done something that its line stands for. */
  begun: boolean;
  /** It ended while its reader was away from the end: its plan stays where it was. */
  kept: boolean;
  open: boolean;
  toggle: () => void;
  activity?: Activity;
  foreground: boolean;
  /** The line's words (lib/turnState.ts): all of it, and what came out of the turn. */
  summary: string;
  out: string;
}

/**
 * The one line over a turn's work: the same place, size and order while the agent works and once it has finished.
 * Without `toggle` there is nothing behind it yet. `still`: its mark holds still, nobody works or a step below says so.
 */
export function TurnLine(props: { open: boolean; toggle?: () => void; hidden?: boolean; still?: boolean; mark?: JSX.Element; children: JSX.Element }) {
  return (
    <button type="button" class="small-line turn-fold-head work-head" disabled={!props.toggle} aria-expanded={props.toggle && props.open} hidden={props.hidden} onClick={() => props.toggle!()}>
      <span class="work-mark">{props.mark ?? <Tessellate size={9} still={props.still} />}</span>
      <span class="turn-fold-words">
        {props.children}
      </span>
      <Show when={props.toggle}><Icon name="chevronDown" size={13} class="chev" /></Show>
    </button>
  );
}

/** Keep the line's DOM identity as the turn grows, including across its final commit. */
export function TurnFold(props: Omit<WorkProps, "summary" | "out"> & { part: typeof import("./LiveNotes") | null; watched: boolean }) {
  // At work it is counted for the reader who opened it: the steps say the rest. While it waits for the person their card
  // says for what, and this line how much was done before.
  const words = createMemo(() => {
    const asks = !!props.fold.live && props.activity?.tone === "warn";
    if (props.fold.live && !props.open && !asks) return;
    const did = foldStats(props.fold, props.session, asks && !props.open);
    // Nothing it hides: no line.
    return props.fold.live || did.steps || did.helpers || did.thoughts || did.other ? turnWords(props.fold, did, asks) : undefined;
  });
  /** Its helpers or a command of it go on: that is its line until they are done. */
  const on = createMemo(() => props.fold.live ? undefined : props.part?.goesOnAfter(props.fold, props.session));
  const summary = () => words()?.line ?? "";
  let line!: HTMLDivElement;
  return (
    <div class="item item-fold" classList={{ watched: props.watched }} data-fold={props.fold.key}>
      <div ref={line} class="turn-fold" classList={{ open: props.open, live: !!props.fold.live, goes: !!on() }}>
        <Show when={props.part} fallback={
          <TurnLine open={false} toggle={props.toggle} hidden={!summary()} still={!props.fold.live}><span class="turn-fold-sum">{summary()}</span></TurnLine>
        }>{part => {
          const Work = part().Work;
          // Pressed before this part was here: the keyboard goes on from the line that takes its place.
          if (line.contains(document.activeElement)) onMount(() => line.querySelector<HTMLElement>(".work-head")!.focus({ preventScroll: true }));
          return <Work {...props} on={on()} summary={summary()} out={words()?.out ?? ""} />;
        }}</Show>
      </div>
    </div>
  );
}
