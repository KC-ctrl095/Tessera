// A file's menu in a chat (an agent's shared file, a web view download, a
// file the user attached): every way it can open on this device, then
// Download and copying text into shared notes. The default way comes first.
import { OPEN_LABEL, defaultOpen, isPictureFile, isTextLike, openFile, openPlaces, saveFile, viewPicture, type OpenIn, type ViewFile } from "../../lib/fileOpen";
import { isDesktopApp } from "../../lib/native";
import { onDemand } from "../../lib/onDemand";
import { toast, toastError } from "../../lib/ui";
import { mention } from "../../lib/mention";
import { fileDestination, focusComposer, openSession, paneShowing } from "../../lib/workspace";
import { copyText } from "../../lib/util";
import type { IconName } from "../icons";
import { openMenu, type Anchor, type MenuItem } from "../primitives";
import "../../styles/ux-know.css";

const fileNote = onDemand(() => import("../../lib/fileNote"));

const ICON: Record<OpenIn, IconName> = { tile: "mosaic", window: "appWindow", app: "external" };
export const COPY_INTO_NOTES = "Copy into shared notes";
export const COPY_INTO_NOTES_HELP = "Assistants and bots can read the copy. Your file won’t change.";

/** Into the message box of the chat it belongs to, by its name (as "Ask about this" of a visual or a note). */
export function askItem(f: ViewFile): MenuItem[] {
  const { sessionId, path } = f;
  if (!sessionId || !path) return [];
  return [{ label: "Ask about this", icon: "chat", description: "Mention it in the chat's message box", onSelect: () => {
    const chat = paneShowing(sessionId) ?? openSession(sessionId, { newPane: true });
    if (chat) void mention(chat, f.name, `file ${path}`).then(() => focusComposer(chat));
  } }];
}

/** The menu's items; `download` replaces the plain Save (a file card's own, with its progress); null: Save stands beside the menu. */
export function fileMenuItems(f: ViewFile, download?: (() => void) | null): MenuItem[] {
  const can = openPlaces(f);
  const first = defaultOpen(f);
  const items: MenuItem[] = [];
  if (isPictureFile(f) && (f.id || f.text !== undefined)) items.push({ label: "View", icon: "maximize", onSelect: () => void viewPicture(f) });
  const order: OpenIn[] = ["tile", "window", "app"];
  if (first) order.sort((a, b) => (a === first ? -1 : b === first ? 1 : 0));
  for (const how of order) {
    if (!can[how]) continue;
    items.push({ label: OPEN_LABEL[how], icon: ICON[how], description: how === first ? "Default for this file on this device" : undefined, onSelect: () => void openFile(f, how) });
  }
  // Linux has a dialog for where; elsewhere it goes to Downloads.
  const ask = isDesktopApp && /Linux/.test(navigator.userAgent) && !!f.id;
  if (items.length && (download !== null || ask)) items.push({ separator: true });
  if (download) items.push({ label: "Save", icon: "download", onSelect: download });
  else if (download !== null && (f.id || (f.text !== undefined && f.from === undefined))) items.push({ label: "Save", icon: "download", onSelect: () => void saveFile(f) });
  if (ask) items.push({ label: "Save as…", icon: "folder", onSelect: () => void saveFile(f, true) });
  // A file the agent read stays where it is: its place is what a person takes to it.
  if (f.path && !f.id) items.push({ label: "Copy path", icon: "copy", onSelect: async () => void ((await copyText(f.path!)) && toast({ level: "success", message: "Copied" })) });
  // (On its card. The menu of a step stays as short as it is.)
  if (f.id) items.push(...askItem(f));
  if (isTextLike(f) && (f.id || f.text !== undefined)) {
    // Load while the menu is open, not when the reader chooses the row.
    void fileNote.load();
    items.push({ label: COPY_INTO_NOTES, icon: "note", description: COPY_INTO_NOTES_HELP, onSelect: async () => {
      const check = fileDestination();
      const m = fileNote.get() ?? await fileNote.load();
      if (m) return m.saveAsNote(f, undefined, check);
      toastError(fileNote.error()?.message, "Couldn't make a note of it");
    } });
  }
  return items;
}

/** Open a file's menu at `anchor`: a small menu beside it, on phones too (no sheet). */
export function openFileMenu(anchor: Anchor, f: ViewFile, download?: (() => void) | null) {
  const target = anchor instanceof HTMLElement ? anchor : document.elementFromPoint(anchor.x, anchor.y);
  openMenu(anchor, fileMenuItems(f, download), "bottom-end", { sheet: false, class: "ux-know-menu", within: target?.closest(".pane") });
}
