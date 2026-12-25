// What a command printed, out of what its agent was told of it (crates/core/src/tools/bash.rs): without how it ended, how
// long it took and what to do about it. A person reads that on the command's line.

/** What the server keeps with the step of a command. One that went on in the background says more (engine/command_steps.rs). */
export interface Kept {
  background?: boolean;
  went_on?: boolean;
  /** The end of what it printed. */
  output?: string;
}

export function commandOutput(told: string, details: unknown): string {
  const kept = details as Kept | undefined;
  if (kept?.went_on && kept.output !== undefined) return kept.output.trimEnd();
  const began = /^Started background job `[^`]*` \([^)]*\)\. First output:\n([\s\S]*)\nUse `job` with id=/.exec(told);
  if (began) return began[1].trimEnd();
  if (/^(No processor is free for this yet|Still running on [^\n]+: no result yet\n|Command running in background with ID)/.test(told)) return "";
  // It went on after this, or it was over.
  const end = kept?.background || kept?.went_on ? /(?:\n|^|\s)\[running · [\d.]+s\]/.exec(told) : /(?:\n|^|\s)\[(?:exit -?\d+|killed|running) · [\d.]+s\]\s*$/.exec(told);
  const output = (end ? told.slice(0, end.index) : told).trimEnd();
  return end && output === "(no output)" ? "" : output;
}
