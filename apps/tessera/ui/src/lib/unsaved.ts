// What stands half-written in a form. Every way out of it (Back, the X, Escape, a press beside it, closing the
// settings around it) goes through `leaveForm`, and that asks each time as long as something would be lost.
import { onCleanup, untrack } from "solid-js";
import { confirmDialog, dialog, setSettingsTab, settingsTab, type SettingsTab } from "./ui";

/** …and the page of the settings it stands on. */
const forms = new Map<() => boolean, SettingsTab | null>();
/** While the component around this is there: `dirty` says whether something in it isn't saved. */
export function holdUnsaved(dirty: () => boolean) {
  forms.set(dirty, untrack(settingsTab));
  onCleanup(() => forms.delete(dirty));
}
const first = () => [...forms.keys()].find((dirty) => dirty());
export const unsaved = () => !!first();

/** Goes at once, or after the question. `true` while it stays open, which is what `useBackToClose` wants to know. */
export function leaveForm(go: () => void, dirty: () => boolean = unsaved): boolean {
  if (dialog()) return true;
  if (!dirty()) {
    go();
    return false;
  }
  // Closing the settings from another page of theirs: the question comes where the form is.
  const at = dirty === unsaved && forms.get(first()!);
  if (at && settingsTab()) setSettingsTab(at);
  void confirmDialog({ title: "Discard changes?", confirmLabel: "Discard changes", cancelLabel: "Keep editing", danger: true }).then((yes) => yes && go());
  return true;
}

/** What a form saves: where nothing was changed in it since it was `opened`, what another device or an agent wrote meanwhile stays. */
export function withNewer<T extends object>(mine: T, opened: T, now: T | undefined): T {
  const out = { ...mine };
  if (now) for (const k of Object.keys({ ...now, ...mine }) as (keyof T)[]) if (JSON.stringify(mine[k]) === JSON.stringify(opened[k])) out[k] = now[k];
  return out;
}

// Loading the page again would take it along too: there the browser asks.
window.addEventListener("beforeunload", (e) => unsaved() && e.preventDefault());
