// Scheduled-job actions belong to optional job controls, not first paint.
import type { ChatState } from "./chatState";
import { api, call, state } from "./store";
import type { Job } from "../proto/Job";
import { confirmDialog, setBotEditor, setJobEditor, setSettingsTab, toast, toastError } from "./ui";
import { openSession } from "./workspace";
import type { MenuItem } from "../components/primitives";
import { describeSchedule, planOf, timeWords } from "./schedule";
import { clock } from "./sharedClock";
import { timeOf, when, whenIn } from "./when";

/** The run's live state is separate from whether future runs are scheduled. */
export function jobRunStatus(j: Job) {
  const status = j.last_session && state.sessions[j.last_session]?.info.status;
  if (status === "awaiting_approval") return "Needs approval";
  if (j.last_status === "checking") return "Checking now";
  if (j.last_status === "running" || status === "running" || status === "compacting") return "Running now";
  return "";
}

/** How a run went: its sign, if it needs one, and its words. */
const RUN_SAYS: Record<string, { words: string; kind?: ChatState["kind"] }> = {
  ok: { words: "Finished" },
  error: { words: "Failed", kind: "stopped" },
  stopped: { words: "Stopped by you" },
  paused: { words: "Stopped before it was done", kind: "stopped" },
  interrupted: { words: "Cut off when the server stopped", kind: "stopped" },
  blocked: { words: "Wasn’t allowed to run", kind: "stopped" },
  quiet: { words: "Nothing to report" },
  unchanged: { words: "Nothing new" },
  notified: { words: "Sent you a notification" },
  running: { words: "Running", kind: "working" },
  checking: { words: "Checking", kind: "working" },
};
export const runSays = (status: string | undefined) => RUN_SAYS[status ?? ""] ?? { words: status ?? "Ran" };

export function jobLimit(j: Job) {
  return j.max_runs ? `At most ${j.max_runs} ${j.max_runs === 1 ? "run" : "runs"} (${j.runs ?? 0} already started)` : "No run limit";
}

/** It was for one date, and that has come. */
const isDone = (j: Job) => !!j.ended && planOf(j.schedule)?.on === "once";
export const jobOff = (j: Job) => (isDone(j) ? "Done" : j.ended ? "Ended" : "Paused");
export function jobScheduleStatus(j: Job) {
  return !j.enabled ? jobOff(j) : j.next_run ? `Next: ${nextAt(j.next_run)}` : "Next run not available";
}

/** The day of what is to come: "today", "tomorrow", "Mon", "Dec 28". */
function dayOf(at: number) {
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date(clock()).setHours(0, 0, 0, 0)) / 86_400_000);
  return days < 1 ? "today" : days < 2 ? "tomorrow" : when(at);
}
export const nextAt = (at: number) => `${dayOf(at)} at ${timeOf(at)}`;
/** When it comes next, as far as its schedule doesn't say it: the day alone where that has the time. */
export function nextWords(j: Job): string {
  const plan = planOf(j.schedule), at = j.enabled && j.next_run;
  return !at || plan?.on === "once" ? "" : plan && "time" in plan ? dayOf(at) : nextAt(at);
}

/** The quiet line under its name: how often, and how the last run went. */
export function jobLine(j: Job): string {
  // Beside it the row says when it comes next: a date, or the time of day after a run, needn't stand there twice.
  const plan = j.enabled && j.next_run ? planOf(j.schedule) : undefined;
  const often = plan?.on === "once" ? `Once at ${timeWords(plan.time)}` : describeSchedule(j.schedule);
  const at = j.last_end ?? j.last_run, says = runSays(j.last_status).words;
  // (That a reminder came is no news of it.)
  if (!at || (j.reminder && j.last_status === "notified")) return often;
  return `${plan && "time" in plan ? often.replace(` at ${timeWords(plan.time)}`, "") : often} · ${says[0].toLowerCase()}${says.slice(1)} ${whenIn(at)}`;
}

export function jobEndReached(j: Job) {
  return !!j.ended || (!!j.max_runs && (j.runs ?? 0) >= j.max_runs) || (!!j.until && Date.now() >= j.until);
}

/** What can be done with a task in a list (the sidebar's, its bot's): its last run, run it now, pause it, delete it. */
export function jobMenuItems(j: Job, go: { edit: () => void; open: (session: string) => void }): MenuItem[] {
  const running = jobRunStatus(j);
  return [
    { label: "Edit…", icon: "pencil", onSelect: go.edit },
    ...(j.last_session ? [{ label: running === "Needs approval" ? "Open run to answer" : "Open the last run", icon: "chat" as const, onSelect: () => go.open(j.last_session!) }] : []),
    ...(running && j.last_session ? [{ label: "Stop this run", icon: "stop" as const, onSelect: () => void stopJobRun(j) }] : []),
    ...(!running && !jobEndReached(j) ? [{ label: "Run now", icon: "play" as const, onSelect: () => void confirmRunJob(j) }] : []),
    ...(!jobEndReached(j) ? [{ label: j.enabled ? "Pause future runs" : "Resume scheduled runs", icon: j.enabled ? "pause" as const : "play" as const,
      disabled: j.last_status === "checking", onSelect: () => void api.saveJob({ ...j, enabled: !j.enabled }).catch((e) => toastError(e)) }] : []),
    { separator: true },
    { label: "Delete…", icon: "trash", danger: true, onSelect: () => void deleteJob(j) },
  ];
}

export async function stopJobRun(j: Job) {
  const id = j.last_session;
  if (!id || !(await confirmDialog({
    title: `Stop this run of “${j.name}”?`,
    body: "This ends work in this run's chat, including its helpers. The schedule stays as it is.",
    confirmLabel: "Stop this run", danger: true,
  }))) return;
  try { await api.abort(id, state.server?.scoped_stop ? "abort_all" : "abort"); }
  catch (e) { toastError(e, "Could not stop this run"); }
}

/** Asks first only where it uses up a run. `quiet`: what started is in view. */
export async function confirmRunJob(j: Job, quiet?: boolean) {
  const left = j.max_runs ? j.max_runs - (j.runs ?? 0) : undefined;
  if (left !== undefined && !(await confirmDialog({
    title: `Run “${j.name}” now?`,
    body: `${left === 1 ? "This uses the last run allowed." : `This counts as one of ${left} runs left.`}${j.enabled ? "" : " The schedule stays paused."}`,
    confirmLabel: "Run now",
  }))) return;
  await runJobNow(j, quiet);
}

export async function runJobNow(j: Job, quiet?: boolean): Promise<boolean> {
  try {
    if (j.check && state.server?.job_requests_v2) {
      const status = await call<"checking">({ method: "run_job_check", params: { id: j.id } });
      if (status === "checking" && !quiet) toast({ level: "success", message: `“${j.name}” check started` });
      return true;
    }
    // (A reminder has no chat: it arrives.)
    const info = await api.runJob(j.id);
    if (!quiet && info) toast({ level: "success", message: `“${j.name}” started`, action: { label: "Open", run: () => {
      setSettingsTab(null); setBotEditor(null); setJobEditor(null); openSession(info.id, { newPane: true });
    } } });
    return true;
  } catch (e) { toastError(e, "Run failed"); return false; }
}

export async function deleteJob(j: Job): Promise<boolean> {
  if (!(await confirmDialog({ title: `Delete “${j.name}”?`, body: "Past runs stay in your chat history.", confirmLabel: "Delete", danger: true }))) return false;
  try { await api.deleteJob(j.id); return true; }
  catch (e) { toastError(e); return false; }
}

/** A nominal day, before downtime, slow runs or clock changes. */
export function jobCost(j: Job): string {
  const schedule = j.schedule.trim();
  const every = /^@every\s*(\d+)\s*(s|m|h|d)?$/i.exec(schedule);
  const step = /^(?:\S+\s+)?\*\/(\d+) \* \* \* [*?]$/.exec(schedule);
  const perDay = every ? 86400 / (Number(every[1]) * ({s:1, m:60, h:3600, d:86400}[every[2]?.toLowerCase() ?? "m"] ?? 60))
    : step ? 24 * Math.ceil(60 / Number(step[1]))
    : /^(?:@daily|@midnight|\d+ \d+ \* \* \*)$/.test(schedule) ? 1
    : schedule === "@hourly" || /^\d+ \* \* \* \*$/.test(schedule) ? 24 : 0;
  const rate = Number.isInteger(perDay) && perDay > 0 ? `${perDay} ${perDay === 1 ? "run" : "runs"} a day` : "Each scheduled run";
  if (j.check?.notify) return `${rate}, no model`;
  return j.check ? `${rate}, uses a model only with output` : rate;
}

export async function cleanJobChats(j: Job) {
  try {
    const count = await api.cleanJobChats(j.id, false);
    if (!count) return toast({ level: "info", message: "No older unused run chats to remove." });
    if (!(await confirmDialog({ title: `Remove ${count} older run chats?`,
      body: `Only unused runs for “${j.name}” past its newest 50. Pinned, opened here, continued, and archived chats stay.`,
      confirmLabel: "Remove", danger: true }))) return;
    const removed = await api.cleanJobChats(j.id, true);
    toast({ level: "success", message: `Removed ${removed} older run chats.` });
  } catch (e) { toastError(e); }
}
