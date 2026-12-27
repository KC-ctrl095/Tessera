import { Show, createMemo, createSignal } from "solid-js";
import { useClock } from "../../lib/clock";
import type { SessionState } from "../../lib/store";
import { stepOpen } from "../../lib/ui";
import { fmtDuration } from "../../lib/util";
import { Icon, Tessellate } from "../icons";
import { Markdown } from "./Markdown";

/** The lines of reasoning, as plain text. */
const plainLines = (s: string) => s
  .replace(/```[\s\S]*?(```|$)/g, " ")
  .replace(/\*\*|__|`|^#{1,6}\s+|^>\s?/gm, "")
  .replace(/\[(.*?)\]\(.*?\)/g, "$1")
  .split(/\n+/).map((l) => l.trim()).filter(Boolean);
/** The last one (for the one-line live preview). */
function lastLine(s: string): string {
  const l = plainLines(s).at(-1) ?? "";
  return l.length > 240 ? "…" + l.slice(-240) : l;
}

/**
 * Reasoning, as one quiet row: "Thinking · 8s" with the working indicator
 * and a one-line live preview while it streams, "Thought for 12s" after.
 * Click to read all of it. Never animates its height. `brief`: a row of an opened turn, told by its first line,
 * which simply goes on when it is opened. Opened while it is written it stays as it is until it is closed: its
 * first line doesn't leave what is being read for the row above it. `name`: which one of its chat (`of`) it is.
 */
export function ThinkingBlock(props: { of?: SessionState; name?: string; text: string; live?: boolean; ms?: number; startedAt?: number; brief?: boolean }) {
  const [open, setOpen] = stepOpen(props.of, () => props.name ?? "");
  const [asWritten, setAsWritten] = createSignal(false);
  const toggle = () => { setAsWritten(!open() && !!props.live); setOpen(!open()); };
  const now = useClock(() => !!props.live);
  const elapsed = () => (props.startedAt ? Math.max(0, now() - props.startedAt) : 0);
  const label = () => {
    if (props.live) return elapsed() >= 1000 ? `Thinking · ${fmtDuration(elapsed())}` : "Thinking";
    if (props.ms && props.ms > 500) return `Thought for ${fmtDuration(props.ms)}`;
    return "Thought";
  };
  /** Its first line in plain words, and the rest of it. One that begins with a block is not told by a line. */
  const parts = createMemo(() => {
    const [, first, rest] = /^\s*(?!```|~~~|\|)([^\n]*)([^]*)$/.exec(props.text) ?? [];
    const line = first ? plainLines(first)[0] ?? "" : "";
    return line ? { line, rest: rest.trim() } : { line, rest: props.text };
  });
  const told = () => !!props.brief && !props.live && !asWritten();
  const preview = createMemo(() => told() ? parts().line : props.live && !open() ? lastLine(props.text.slice(-2400)) : "");
  const body = () => told() ? parts().rest : props.text;
  return (
    <div class="thinking" classList={{ open: open(), live: !!props.live }}>
      <button type="button" class="thinking-head" aria-expanded={open()} onClick={toggle}>
        <span class="thinking-icon">
          <Show when={props.live} fallback={<Icon name="brain" size={14} />}>
            <Tessellate size={9} />
          </Show>
        </span>
        <Show when={!props.brief || props.live || !preview()} fallback={<span class="sr-only">Thought</span>}>
          <span class="thinking-label">{label()}</span>
        </Show>
        <Show when={preview()}>
          <span class="thinking-preview">{preview()}</span>
        </Show>
        <Show when={props.brief && !props.live && preview() && (props.ms ?? 0) >= 1000}>
          <span class="tool-meta"><span class="tool-time">{fmtDuration(props.ms!)}</span></span>
        </Show>
        <Icon name="chevronDown" size={13} class="chev" />
      </button>
      <Show when={open() && body()}>
        <div class="thinking-body">
          <Markdown text={body()} streaming={props.live} />
        </div>
      </Show>
    </div>
  );
}
