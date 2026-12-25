// What a mosaic's menu does: its name, on which devices it is, deleting it (with Undo). Loaded when the page is at rest.
import { createComponent } from "solid-js";
import { Arrangements } from "../components/Arrangements";
import type { MenuItem } from "../components/primitives";
import { bringBack, closedTile } from "./reopen";
import { confirmDialog, promptDialog, toast } from "./ui";
import { ownRow } from "./util";
import { deleteWorkspace, paneSession, setMosaicLocal, setMosaicName, workspace } from "./workspace";

/** Give a mosaic a name (empty: back to "Mosaic N"). */
export async function renameMosaic(index: number) {
  const next = await promptDialog({
    title: `Rename “${workspace.titleOf(index)}”`,
    value: workspace.nameOf(index) ?? "",
    placeholder: `Mosaic ${index + 1}`,
    confirmLabel: "Rename",
  });
  if (next !== null) setMosaicName(index, next);
}

/** Keep a mosaic on this device only, or share it with your other devices again (with Undo). */
export function toggleMosaicLocal(index: number) {
  const on = !workspace.localOf(index);
  setMosaicLocal(index, on);
  toast({
    level: "info",
    message: on
      ? `“${workspace.titleOf(index)}” is only on this device now. Your other devices no longer show it.`
      : `“${workspace.titleOf(index)}” is shared with your other devices again.`,
    action: { label: "Undo", run: () => setMosaicLocal(index, !on) },
  });
}

/** A mosaic's options (strip, overviews): open it, rename it, how its tiles stand, keep it on this device, delete it. */
export function mosaicMenuItems(i: number, open: () => void): MenuItem[] {
  const local = workspace.localOf(i);
  return [
    { heading: workspace.titleOf(i) },
    { label: "Open", icon: "mosaic", onSelect: open },
    { label: "Rename…", icon: "pencil", onSelect: () => void renameMosaic(i) },
    ...(ownRow() ? [] : [{
      label: "Only on this device",
      icon: "lock" as const,
      checked: local,
      description: local ? "Your other devices don't show it" : "Your other devices stop showing it",
      onSelect: () => toggleMosaicLocal(i),
    }]),
    ...(workspace.mode() === "tile" && workspace.orderOf(i).length > 1
      ? [{ separator: true as const }, { row: () => createComponent(Arrangements, { index: i }) }]
      : []),
    { separator: true },
    { label: "Delete mosaic…", icon: "trash", danger: true, onSelect: () => void confirmDeleteMosaic(i) },
  ];
}

/** Delete a mosaic after confirming. Its tiles close, the chats stay in the list, and Undo brings it back. */
export async function confirmDeleteMosaic(index: number) {
  const title = workspace.titleOf(index), name = workspace.nameOf(index), local = workspace.localOf(index), tiles = workspace.orderOf(index);
  const n = tiles.filter(paneSession).length;
  if (!(await confirmDialog({
    title: `Delete “${title}”?`,
    body: n ? `Its ${n === 1 ? "chat stays" : `${n} chats stay`} in the list.` : tiles.length ? "Its tiles close." : "It’s empty.",
    confirmLabel: "Delete",
    danger: true,
  }))) return;
  deleteWorkspace(index);
  if (tiles.length) toast({ level: "info", message: `“${title}” deleted`, action: { label: "Undo", run: () => {
    for (const id of tiles) {
      const t = closedTile(id, () => true);
      if (t) bringBack(t);
    }
    const at = workspace.active();
    if (name) setMosaicName(at, name);
    if (local) setMosaicLocal(at, true);
  } } });
}
