// Keep a cancellable host on screen while confirmation code is unavailable.
// This host never imports rewindAction or sends a rewind (including dry runs).
import { Show, onCleanup } from "solid-js";
import { onDemand } from "../../lib/onDemand";
import { setRewindDialog, type RewindSpec } from "../../lib/ui";
import { PartError } from "../PartError";
import { Modal } from "../primitives";

const rewind = onDemand(() => import("./Rewind"), "Rewind");

export function RewindHost(props: { spec: RewindSpec }) {
  if (!rewind.error()) void rewind.load();
  const close = () => setRewindDialog(null);
  // Left without an answer, however that came: nothing is sent.
  onCleanup(() => props.spec.answer?.());
  return <Show when={rewind.get()} fallback={
    <Modal title={props.spec.answer ? "Files" : "Rewind to here"} size="md" class="rewind-dialog rewind-chunk" onClose={close}>
      <div class="modal-body">
        <Show when={rewind.error()} fallback={<p role="status" aria-busy="true">Loading rewind preview…</p>}>
          <PartError error={rewind.error()} retry={rewind.retry} />
        </Show>
      </div>
      <footer class="rewind-foot"><button type="button" class="btn btn-ghost" onClick={close}>Cancel</button></footer>
    </Modal>
  }>
    {(m) => {
      const Dialog = props.spec.answer ? m().FilesDialog : m().RewindDialog;
      return <Dialog spec={props.spec} />;
    }}
  </Show>;
}
