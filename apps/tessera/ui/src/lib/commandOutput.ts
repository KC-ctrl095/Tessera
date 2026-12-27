// What a command printed, out of what its agent was told of it (crates/core/src/tools/bash.rs): without how it ended, how
// long it took and what to do about it. A person reads that on the command's line.

import { humanBytes } from "./images";

/** What the server keeps with the step of a command. One that went on in the background says more (engine/command_steps.rs). */
export interface Kept {
  background?: boolean;
  went_on?: boolean;
  /** The end of what it printed. */
  output?: string;
  /** It was ended before it was done. Tessera ran it: under this name, and here (it looked for what was left of it) or on another computer. */
  stopped?: boolean;
  job_id?: string | null;
  cleanup_pending?: boolean;
}

export function commandOutput(told: string, details: unknown): string {
  const kept = details as Kept | undefined;
  if (kept?.went_on && kept.output !== undefined) return kept.output.trimEnd();
  const began = /^Started background job `[^`]*` \([^)]*\)\. First output:\n([\s\S]*)\nUse `job` with id=/.exec(told);
  if (began) return began[1].trimEnd();
  if (/^(No processor is free for this yet|Still running on [^\n]+: no result yet\n|Command running in background with ID)/.test(told)) return "";
  // Of one that was stopped the agent reads more behind the line of its end, the last that begins with a bracket. What comes from another
  // computer stands between such a line and one for the agent.
  const stopped = kept?.stopped && kept.job_id;
  if (stopped) told = kept.cleanup_pending === undefined ? told.slice(told.indexOf("\n") + 1, told.lastIndexOf("\n")) : told.slice(0, told.indexOf("]", told.lastIndexOf("\n[") + 1) + 1);
  // It went on after this, or it was over.
  const end = (kept?.background || kept?.went_on ? /(?:\n|^|\s)\[running · [\d.]+s\]/
    : stopped ? /(?:^|\s)\[(?:exit|killed|stopped|not started)\b[^\]\n]*\]$/ : /(?:\n|^|\s)\[(?:exit -?\d+|killed|running) · [\d.]+s\]\s*$/).exec(told);
  const output = (end ? told.slice(0, end.index) : told).trimEnd();
  return end && output === "(no output)" ? "" : bothEnds(output);
}

/** Of a very long answer the server keeps the start and the end (tools/mod.rs `fit_output`). A person reads between them what is missing;
 *  where its agent finds that is for the agent. */
export function bothEnds(told: string): string {
  return told.replace(/\n\n\[Output truncated\. Full output \(\d+ bytes\) saved as artifact `[^`]*`; use recall with [^\n]*]/, "")
    .replace(/\n\[… (\d+) bytes \/ (\d+) lines omitted …]\n/, (_, bytes, lines) => `\n[… ${lines > 1 ? `${(+lines).toLocaleString()} lines` : humanBytes(+bytes)} left out …]\n`);
}
