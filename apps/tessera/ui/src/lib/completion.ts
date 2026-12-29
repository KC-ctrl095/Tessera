// Completion acknowledgements are protocol, not conversation content.
import type { Entry } from "../proto/Entry";
import rules from "./answer-rules.json";

const space = `[${rules.space}]`;
const edges = new RegExp(`^${space}+|${space}+$`, "g");
const breaks = new RegExp(`[${rules.lineBreak}]`);
const ackEdges = new RegExp(`^[✓✔✅.!${rules.space}]+|[✓✔✅.!${rules.space}]+$`, "gu");
export const trimAnswerText = (text: string) => text.replace(edges, "");

export function isHarnessNote(e: Entry | undefined, label: string): boolean {
  if (e?.kind !== "user" || e.author !== "harness") return false;
  for (const part of e.content) if (part.type === "text") {
    const text = trimAnswerText(part.text);
    if (text) return text.startsWith(label);
  }
  return false;
}

/** Narrow fallback for servers/history predating the source marker. */
export function isCheckAck(text: string): boolean {
  const t = trimAnswerText(text);
  return /[✓✔✅]/u.test(t) && !breaks.test(t) && /^(?:done|checked|ok|okay|acknowledged)?$/i.test(t.replace(ackEdges, ""));
}

/** Buffer only an acknowledgement-shaped prefix, never arbitrary short answers. */
export function possibleCheckAck(text: string): boolean {
  const t = text.replace(ackEdges, "").toLowerCase();
  return ["done", "checked", "ok", "okay", "acknowledged"].some((word) => word.startsWith(t));
}

export function isLegacyCheckAck(previous: Entry | undefined, e: Entry): boolean {
  if (!previous || previous.seq + 1 !== e.seq || !isHarnessNote(previous, "[Completion check]") || e.kind !== "assistant") return false;
  let text = "";
  for (const p of e.content) {
    if (p.type === "tool_call" && p.name !== "task") return false;
    if (p.type === "text") text += p.text;
  }
  return isCheckAck(text);
}

export function isProtocolEntry(e: Entry, previous?: Entry): boolean {
  return isHarnessNote(e, "[Completion check]") || (e.kind === "assistant" &&
    (e.author === "harness:completion" || (isLegacyCheckAck(previous, e) && !e.content.some(p => p.type === "tool_call"))));
}
