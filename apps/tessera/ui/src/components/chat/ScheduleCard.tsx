// A scheduled task an agent made, in the chat: the same card a file and a note get (styles/files.css).
// It says in words when it runs; a tap opens the task.
import { Show } from "solid-js";
import { jobOff } from "../../lib/jobActions";
import { describeSchedule } from "../../lib/schedule";
import { plainText, state, type SessionState } from "../../lib/store";
import { argsObject } from "../../lib/tools";
import { openJobEditor } from "../../lib/ui";
import { Icon } from "../icons";

export function ScheduleCard(props: { session: SessionState; callId: string; args: unknown }) {
  const result = () => props.session.results[props.callId];
  const asked = () => argsObject(props.args) ?? {};
  // A server from before this says the task only in its answer's words.
  const id = () => (result()?.details as { job?: { id?: string } } | null | undefined)?.job?.id ?? /^Saved job (\S+) /.exec(plainText(result()?.content ?? []))?.[1];
  /** The task as it is now: it may have been renamed, moved to another time, paused or deleted since. */
  const job = () => state.jobs.find((j) => j.id === id());
  const name = () => job()?.name || String(asked().name || asked().message || "Scheduled task");
  const line = () => [
    describeSchedule(job()?.schedule ?? String(asked().schedule ?? "")),
    job() ? (job()!.enabled ? "" : jobOff(job()!)) : result() && state.jobs.length ? "Deleted" : "",
  ].filter(Boolean).join(" · ");
  return (
    <button type="button" class="board-card schedule-card" disabled={!job()} aria-label={`Open scheduled task “${name()}”`} onClick={() => openJobEditor({ ...job()! })}>
      <span class="board-card-art" aria-hidden="true"><Icon name="clock" size={18} /></span>
      <span class="board-card-text">
        <span class="board-card-title">{name()}</span>
        <span class="board-card-meta"><span>{line()}</span></span>
      </span>
      <Show when={job()}><span class="btn btn-sm board-card-open" aria-hidden="true">Open</span></Show>
    </button>
  );
}
