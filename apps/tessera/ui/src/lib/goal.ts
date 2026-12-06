// Where a chat's goal stands, read only from its task ledger (the agent's `task` tool, Claude
// Code's task list, `/goal`): what the goal bar above the composer and its view show.
import type { Entry } from "../proto/Entry";
import type { PlanItem } from "../proto/PlanItem";
import type { TaskLedger } from "../proto/TaskLedger";
import { argsObject } from "./tools";
import { startsTurn } from "./transcript";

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
  total: number;
  /** The step in progress, else the next one to do (1-based `n`). */
  current: { n: number; text: string; now: boolean } | null;
  /** "Done when" checks: how many, met (or not checkable), not met, not checked yet. */
  checks: { total: number; met: number; unmet: number; open: number };
  phase: GoalPhase;
  /** Done: changed since the latest message, or the agent is working (what the chat is about now). Else true. */
  fresh: boolean;
  /** When the ledger last changed (ms), 0 when the server doesn't say. */
  updatedAt: number;
  /** Finished steps moved to the archive to keep the ledger small. */
  archivedSteps: number;
}

const settled = (p: PlanItem) => p.status === "done" || p.status === "skipped";

/** Fields of a `task` call that change the ledger (tools/meta.rs `LEDGER_FIELDS`). */
const LEDGER_FIELDS = ["goal", "constraints", "plan", "update", "add_decisions", "open_questions", "add_artifacts", "add_notes", "decisions", "artifacts", "notes", "remove", "done_criteria", "verify"];
/** Claude Code's task list tools (they keep the same ledger's plan). */
const CLAUDE_TASKS = /^(TodoWrite|TaskCreate|TaskUpdate)$/;

/** When the latest message that started a turn was sent, and whether anything since changed the ledger. */
export function latestExchange(entries: readonly Entry[]): { since: number; touched: boolean } {
  let touched = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (startsTurn(e)) return { since: e.ts, touched };
    if (e.kind === "user" && e.author === "goal") touched = true;
    if (e.kind === "assistant") {
      for (const p of e.content) {
        if (p.type !== "tool_call") continue;
        if (CLAUDE_TASKS.test(p.name)) touched = true;
        else if (p.name === "task") {
          const a = argsObject(p.arguments);
          if (a && LEDGER_FIELDS.some((f) => f in a)) touched = true;
        }
      }
    }
  }
  // The message is on an older page: count it as current rather than hide real work.
  return { since: 0, touched: true };
}

/** `entries`: read only for a finished goal (whether the chat moved on since), so long turns cost nothing. */
export function goalStatus(task: TaskLedger | undefined, running: boolean, entries: () => readonly Entry[]): GoalStatus | null {
  if (!task) return null;
  const goal = task.goal?.trim() ?? "";
  const steps = task.plan ?? [];
  const criteria = task.done_criteria ?? [];
  if (!goal && !steps.length && !criteria.length) return null;
  const done = steps.filter(settled).length;
  const total = steps.length;
  const at = steps.findIndex((p) => p.status === "in_progress");
  const next = at >= 0 ? at : steps.findIndex((p) => p.status === "pending");
  const current = next >= 0 ? { n: next + 1, text: steps[next].text, now: at >= 0 } : null;
  const checks = { total: criteria.length, met: 0, unmet: 0, open: 0 };
  criteria.forEach((_, i) => {
    const st = task.criteria?.[i]?.status ?? "unchecked";
    if (st === "met" || st === "unverifiable") checks.met++;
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
            : at < 0 && steps.some((p) => p.status === "blocked")
              ? "blocked"
              : "paused";
  const updatedAt = task.updated_at ?? 0;
  let fresh = true;
  if (phase === "done" && !running) {
    const latest = latestExchange(entries());
    fresh = updatedAt ? updatedAt >= latest.since : latest.touched;
  }
  return { goal, steps, done, total, current, checks, phase, fresh, updatedAt, archivedSteps: Number(task.archived?.plan?.count ?? 0) };
}

/** Whether the bar is up: a finished goal steps aside once the chat has moved on (the view still opens with /goal). */
export function goalShown(g: GoalStatus | null): boolean {
  return !!g && (g.phase !== "done" || g.fresh);
}
