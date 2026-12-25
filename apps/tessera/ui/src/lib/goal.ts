// Where a chat's goal stands, read only from its task ledger (the agent's `task` tool, Claude
// Code's task list, `/goal`). The inline plan and the full goal view share these counts.
import type { Entry } from "../proto/Entry";
import type { PlanItem } from "../proto/PlanItem";
import type { TaskLedger } from "../proto/TaskLedger";
import { setsGoal } from "./images";
import { argsObject } from "./tools";
import { startsTurn } from "./transcript";
import { plural } from "./util";

/**
 * - working: the agent is at it now;
 * - paused: steps are left and nothing runs;
 * - blocked: it stopped at a blocked step;
 * - checking: every step is settled, a "done when" check is still open;
 * - unmet: every step is settled, a check did not pass;
 * - done: every step settled and every check met (or not checkable);
 * - set: a goal without a plan or checks (nothing to measure).
 */
export type GoalPhase = "working" | "paused" | "blocked" | "checking" | "unmet" | "done" | "set";

export interface GoalStatus {
  goal: string;
  steps: PlanItem[];
  /** Steps settled (done or skipped). */
  done: number;
  skipped: number;
  total: number;
  /** The active, stopped, or next step (1-based `n`). */
  current: { n: number; step: PlanItem } | null;
  checks: { total: number; met: number; unmet: number; open: number; unverifiable: number };
  phase: GoalPhase;
  /** Done: changed since the latest message. Else true. */
  fresh: boolean;
  /** When the ledger last changed (ms), 0 when the server doesn't say. */
  updatedAt: number;
  /** Finished steps moved to the archive to keep the ledger small. */
  archivedSteps: number;
}

export const stepSettled = (p: PlanItem) => p.status === "done" || p.status === "skipped";

export function checkResult(c: GoalStatus["checks"]): string {
  if (!c.total) return "No checks set";
  return [
    c.unmet && `${plural(c.unmet, "check", "checks")} failed`,
    c.unverifiable && `${plural(c.unverifiable, "check", "checks")} could not be checked`,
    c.open && `${plural(c.open, "check", "checks")} not checked yet`,
    c.met && `${plural(c.met, "check", "checks")} passed`,
  ].filter(Boolean).join(" · ");
}

/** Fields of a `task` call that change the ledger (tools/meta.rs `LEDGER_FIELDS`). */
const LEDGER_FIELDS = ["goal", "constraints", "plan", "update", "add_decisions", "open_questions", "add_artifacts", "add_notes", "decisions", "artifacts", "notes", "remove", "done_criteria", "verify"];
/** Claude Code's task list tools (they keep the same ledger's plan). */
const CLAUDE_TASKS = /^(TodoWrite|TaskCreate|TaskUpdate)$/;

/** An entry that changes the ledger: the user's own goal note, or a call of the plan's tools. */
function changesLedger(e: Entry): boolean {
  if (e.kind === "user") return e.author === "goal" || (!e.author && setsGoal(e.content));
  if (e.kind !== "assistant") return false;
  return e.content.some((p) => {
    if (p.type !== "tool_call") return false;
    if (CLAUDE_TASKS.test(p.name)) return true;
    const a = p.name === "task" ? argsObject(p.arguments) : null;
    return !!a && LEDGER_FIELDS.some((f) => f in a);
  });
}

/** When the latest message that started a turn was sent, and whether anything since changed the ledger. */
export function latestExchange(entries: readonly Entry[]): { since: number; touched: boolean } {
  let touched = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (changesLedger(e)) touched = true;
    if (startsTurn(e)) return { since: e.ts, touched };
  }
  // The message is on an older page: count it as current rather than hide real work.
  return { since: 0, touched: true };
}

/** The latest loaded entry that changed the ledger (its seq), or -1: for a server that gives the ledger no time. */
export function lastLedgerChange(entries: readonly Entry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) if (changesLedger(entries[i])) return entries[i].seq;
  return -1;
}

/** `entries`: read only for a finished goal (whether the chat moved on since), so long turns cost nothing. */
export function goalStatus(task: TaskLedger | undefined, running: boolean, entries: () => readonly Entry[]): GoalStatus | null {
  if (!task) return null;
  const goal = task.goal?.trim() ?? "";
  const steps = task.plan ?? [];
  const criteria = task.done_criteria ?? [];
  if (!goal && !steps.length && !criteria.length) return null;
  let done = 0, skipped = 0;
  for (const p of steps) {
    if (stepSettled(p)) done++;
    if (p.status === "skipped") skipped++;
  }
  const total = steps.length;
  const at = steps.findIndex((p) => p.status === "in_progress");
  const stopped = steps.findIndex((p) => p.status === "blocked");
  const next = at >= 0 ? at : stopped >= 0 ? stopped : steps.findIndex((p) => p.status === "pending");
  const current = next >= 0 ? { n: next + 1, step: steps[next] } : null;
  const checks = { total: criteria.length, met: 0, unmet: 0, open: 0, unverifiable: 0 };
  criteria.forEach((_, i) => {
    const st = task.criteria?.[i]?.status ?? "unchecked";
    if (st === "met") checks.met++;
    else if (st === "unverifiable") checks.unverifiable++;
    else if (st === "unmet") checks.unmet++;
    else checks.open++;
  });
  const allSettled = done === total;
  const phase: GoalPhase =
    !total && !checks.total
      ? "set"
      : allSettled && !checks.unmet && !checks.open
        ? "done"
        : running
          ? "working"
          : allSettled
            ? checks.unmet
              ? "unmet"
              : "checking"
            : at < 0 && stopped >= 0
              ? "blocked"
              : "paused";
  const updatedAt = task.updated_at ?? 0;
  let fresh = true;
  if (phase === "done") {
    const latest = latestExchange(entries());
    fresh = updatedAt ? updatedAt >= latest.since : latest.touched;
  }
  return { goal, steps, done, skipped, total, current, checks, phase, fresh, updatedAt, archivedSteps: Number(task.archived?.plan?.count ?? 0) };
}

/** Whether the plan is in the conversation: a finished goal steps aside once the chat has moved on (the view still opens with /goal). */
export function goalShown(g: GoalStatus | null): boolean {
  return !!g && (g.phase !== "done" || g.fresh);
}
