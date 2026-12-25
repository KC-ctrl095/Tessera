// A question that is over, from the call that asked it and what came back: what the chat's own line of it says
// and opens (components/board/BoardCards.tsx).
import type { ToolResultEntry } from "./store";
import { plainText } from "./store";
import { argsObject } from "./tools";

export interface Asked {
  prompt: string;
  /** "Chose “Greenhouse”", "Skipped". */
  label: string;
  /** Nobody answered it: said in grey, without a check mark. */
  open: boolean;
  options: { label: string; about?: string; picked: boolean }[];
  /** What they wrote themselves. */
  own: string;
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Why there is no answer, in a person's words. (That the turn was stopped says its own line.) */
const without = (result: string) =>
  /declined to answer|chose not to answer/.test(result) ? "Skipped"
    : /wrote in the chat|replied_in_chat|sent a message while/.test(result) ? "Answered in the chat"
    : "No answer";

function closed(prompt: string, options: Asked["options"], answer: string | null, result: string): Asked {
  if (!answer) return { prompt, options, own: "", open: true, label: without(result) };
  const parts = answer.split(", ");
  const own = parts.filter((p) => !options.some((o) => o.label === p || (o.label.includes(", ") && answer.includes(o.label) && o.label.includes(p)))).join(", ");
  for (const o of options) o.picked = parts.includes(o.label) || (o.label.includes(", ") && answer.includes(o.label));
  const picked = options.filter((o) => o.picked).map((o) => `“${o.label}”`);
  return { prompt, options, own, open: false, label: picked.length ? `Chose ${picked.join(", ")}` : "Answered" };
}

/** Each question of the call. Claude Code may ask several in one. */
export function askedOf(name: string, args: unknown, result: ToolResultEntry): Asked[] {
  const a = argsObject(args) ?? {};
  const said = plainText(result.content);
  if (name === "AskUserQuestion") {
    const answers = (result.details as { answers?: Record<string, unknown> } | null | undefined)?.answers;
    return (Array.isArray(a.questions) ? a.questions : []).filter((q) => text(q?.question)).map((q) => {
      // Kept by servers from before: only in what Claude Code itself says of it.
      const told = () => said.split(`"${q.question}"="`)[1]?.split(/"(?:, "|\. |$)/)[0];
      const options = (Array.isArray(q.options) ? q.options : []).map((o: Record<string, unknown>) => ({ label: text(o?.label), about: text(o?.description), picked: false }));
      return closed(text(q.question), options, text(answers ? answers[q.question] : told()) || null, said);
    });
  }
  const prompt = text(a.prompt);
  const options = (Array.isArray(a.options) ? a.options : []).map((o) => ({ label: text(o), picked: false }));
  const chose = /^The user chose: ([^]*)$/.exec(said);
  if (chose) return [closed(prompt, options, chose[1].trim(), said)];
  const wrote = /^The user answered:\n([^]*)$/.exec(said);
  const yes = /^The user said (yes|no)\./.exec(said)?.[1];
  const label = wrote ? "Answered" : yes ? `Answered ${yes}` : said.startsWith("The user signed") ? "Signed" : null;
  return [label ? { prompt, options, own: wrote?.[1].trim() ?? "", open: false, label } : closed(prompt, options, null, said)];
}
