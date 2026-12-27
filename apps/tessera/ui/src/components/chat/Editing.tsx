// Above the words of a sent message that is being changed: what this is, and the way back.
import { createEffect, untrack } from "solid-js";
import { editing, stillThere } from "../../lib/editing";
import { editingNothing, endEditing, filesAgain, filesToo } from "../../lib/rewindAction";
import type { SessionState } from "../../lib/store";
import { draftIdentity } from "../../lib/workspace";
import { Icon } from "../icons";
import "../../styles/editing.css";
import "./RewindHost"; // (what Send may ask is there before it is needed)

export { endEditing, filesToo };

export function Editing(props: { session: SessionState; paneId: string; busy: boolean }) {
  createEffect(() => {
    const s = props.session, box = draftIdentity(props.paneId), edit = editing(box);
    if (!edit || !s.loaded || s.loading) return;
    if (stillThere(s, edit)) untrack(() => filesAgain(s.info.id, box, edit));
    // (Older messages are not all here: then the server says whether it is.)
    else if (!s.hasOlderHistory || (s.entries[0]?.seq ?? 0) <= edit.seq) editingNothing(props.paneId, box);
  });
  return (
    <div class="editing">
      <Icon name="pencil" size={13} />
      <span class="editing-text" role="status">{props.busy ? "Editing. Sending it stops the agent" : "Editing"}</span>
      <button type="button" class="icon-btn sm" aria-label="Stop editing" data-tip="Stop editing (Esc)" onClick={() => endEditing(props.paneId)}><Icon name="x" size={14} /></button>
    </div>
  );
}
