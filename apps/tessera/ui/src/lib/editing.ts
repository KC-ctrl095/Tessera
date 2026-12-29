// A message that was sent and is being changed: its words are in the message box, and until they are sent the chat
// stays as it is. What is about to go is dimmed. The rest of it is ./rewindAction.ts, which loads with the first "Edit".
import { createStore } from "solid-js/store";
import type { SessionState } from "./store";
import { lsGet, lsSet } from "./util";
import { draftIdentity } from "./workspace";

export interface Editing {
  /** The message, by its place and its time: another one may take the place. */
  seq: number;
  ts: number;
  /** What was in the message box before. */
  before: string;
}
const KEY = "tessera.editing";
/** By message box (`draftIdentity`), as the words in it are kept. */
const [editings, setEditings] = createStore<Record<string, Editing>>(lsGet(KEY, {}));
export const editing = (box: string): Editing | undefined => editings[box];
export const setEditing = (box: string, e?: Editing) => {
  setEditings(box, e!);
  lsSet(KEY, editings);
};
/** Signed out of this server: what stood in its message boxes goes. */
export const forgetEditing = (server: string) => {
  for (const box of Object.keys(editings)) if (JSON.parse(box)[0] === server) setEditing(box);
  if (!Object.keys(editings).length) lsSet(KEY, undefined);
};

export const stillThere = (s: SessionState | undefined, e: Pick<Editing, "seq" | "ts">) =>
  !!s?.entries.some((x) => x.seq === e.seq && x.ts === e.ts && x.kind === "user");
/** From this entry on the chat goes once the message is sent, or while it is on its way. */
export function goesFrom(s: SessionState, paneId: string): number {
  const e = editing(draftIdentity(paneId)) ?? s.pending.find((p) => p.edits)?.edits;
  return e && stillThere(s, e) ? e.seq : Infinity;
}
