// What the live action line shows of an activity, and what a screen reader is told about a turn:
// kept apart so both can be tested.
import type { Entry } from "../proto/Entry";
import { startsTurn } from "./transcript";

interface Shown {
  kind: string;
  verb: string;
  detail?: string;
  file?: string;
  since: number | null;
  tone?: string;
  step?: string;
  until?: number;
  call?: string;
}

/** Two activities that draw the same line. Everything the line shows counts: a call being written shows its growing size (`detail`). */
export function sameActivity(a: Shown | undefined, b: Shown | undefined): boolean {
  return a?.verb === b?.verb && a?.kind === b?.kind && a?.file === b?.file && a?.since === b?.since && a?.detail === b?.detail && a?.tone === b?.tone && a?.step === b?.step && a?.until === b?.until && a?.call === b?.call;
}

export type TurnState = "idle" | "working" | "approval" | "question";

/** How the latest turn ended when it did not simply finish, from its last entries. */
export function turnEnding(entries: readonly Entry[]): "stopped" | "failed" | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (startsTurn(e)) return;
    if (e.kind === "notice" && e.level === "error") return "failed";
    if (e.kind === "notice" && e.level === "info" && e.text.trim() === "Stopped.") return "stopped";
    if (e.kind !== "assistant") continue;
    if (e.stop === "aborted") return "stopped";
    return e.error || e.stop === "error" ? "failed" : undefined;
  }
}

/**
 * What a screen reader hears about a turn: that it now waits for the person, and how it ended.
 * Never the action at hand or the time it has taken: those change with every call and every second,
 * and are there to be read on the line itself.
 */
export function turnAnnouncement(from: TurnState, to: TurnState, ending?: "stopped" | "failed", need = "Needs you"): string {
  if (from === to) return "";
  if (to === "approval" || to === "question") return need;
  if (to !== "idle") return "";
  return ending === "stopped" ? "Stopped" : ending === "failed" ? "The reply failed" : "The reply is ready";
}
