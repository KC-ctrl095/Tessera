// A scheduled task's editor, a view of its own (a full screen on phones): New → More → Scheduled task makes one; a
// task in the sidebar's Scheduled tab opens here. A bot's tasks open here too, kept as that bot's as long as there is one.
import type { Job } from "../proto/Job";
import { botById, state } from "../lib/store";
import { setJobEditor } from "../lib/ui";
import { leaveForm } from "../lib/unsaved";
import { touchUi } from "../lib/util";
import { JobEditor, emptyJob } from "./JobEditor";
import { Modal } from "./primitives";

export function JobEditorView(props: { job: Job | null }) {
  const close = () => setJobEditor(null);
  const leave = () => leaveForm(close);
  // What most want of a new one is a reminder.
  const job = props.job ? { ...props.job } : { ...emptyJob(), ...(state.server?.job_reminders ? { reminder: true } : {}) };
  return (
    // No field takes the focus where that brings up a keyboard, nor over what happened last.
    <Modal onClose={leave} title={props.job ? "Edit scheduled task" : "New scheduled task"} size="lg" class="form-modal job-editor-view" initialFocus={props.job || touchUi() ? ".form-body" : undefined}>
      <JobEditor job={job} onDone={close} onCancel={leave} lockBot={!!botById(props.job?.bot_id)} />
    </Modal>
  );
}
