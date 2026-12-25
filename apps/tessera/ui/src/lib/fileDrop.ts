// A file let go anywhere on a chat goes with the next message there: the message box is a strip, the chat is the whole
// tile. While it is dragged a thin frame shows which tile takes it. Let go beside one, nothing happens (left to itself
// the window would leave the app for the file). Comes soon after the app; what takes files itself is asked first.
import { dropMayHide, droppedFiles } from "./clipboard";
import { prepareAttachmentFiles } from "./images";
import { toastError } from "./ui";
import { draftIdentity, focusPane, isPrivatePane, prepareAttachments, typeIntoComposer } from "./workspace";

/** The files of a drop, and what to put into the text if there turn out to be none. Undefined: it is something else. */
export function dropped(dt: DataTransfer | null): [files: File[] | Promise<File[] | null>, instead?: string] | undefined {
  const files = Array.from(dt?.files ?? []);
  if (files.length) return [files];
  return dropMayHide(dt) ? [droppedFiles(), dt!.getData("text/uri-list") || dt!.getData("text/plain")] : undefined;
}
export const mayBeFiles = (dt: DataTransfer | null) => !!dt && (dt.types.includes("Files") || dropMayHide(dt));

let framed: Element | null | undefined, timer: ReturnType<typeof setTimeout>;
const frame = (tile?: Element | null) => {
  if (framed !== tile) framed?.classList.remove("takes-files");
  (framed = tile)?.classList.add("takes-files");
  // Dragged out of the window, nobody says that it is over.
  clearTimeout(timer);
  if (tile) timer = setTimeout(frame, 1000);
};

/** A picture or a link out of a chat is dragged: only the message box takes that. */
let own = false;
const over = (e: DragEvent) => {
  const at = e.target as Element, files = e.dataTransfer?.types.includes("Files");
  if (!mayBeFiles(e.dataTransfer) || e.defaultPrevented || at.closest("input[type=file]")) return frame();
  const box = at.closest(".composer"), tile = own && !box ? undefined : at.closest<HTMLElement>("[data-pane-id]");
  const takes = tile?.querySelector(".composer") ? tile : undefined;
  frame(takes);
  // (A link may be meant for a field.)
  if (!takes && !files && at.closest("input, textarea, [contenteditable]")) return;
  e.preventDefault();
  if (e.dataTransfer && !takes) e.dataTransfer.dropEffect = "none";
  return takes;
};
addEventListener("dragstart", () => { own = true; }, true);
addEventListener("dragend", () => { own = false; frame(); }, true);
addEventListener("dragover", over);
addEventListener("drop", (e) => {
  const id = over(e)?.dataset.paneId, got = dropped(e.dataTransfer);
  own = false;
  frame();
  if (!id || !got) return;
  const identity = draftIdentity(id), [files, instead] = got, ready = prepareAttachments(identity);
  focusPane(id);
  void prepareAttachmentFiles(files, ready, isPrivatePane(id), () => {
    if (instead && draftIdentity(id) === identity) typeIntoComposer(id, instead);
  }).catch((err) => toastError(err, "Could not attach file")).finally(ready.finish);
});
