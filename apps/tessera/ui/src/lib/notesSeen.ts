// What agents wrote since the notes were last looked at on this device: the number on the sidebar's Notes tab.
import { createEffect, createMemo, createRoot, createSignal } from "solid-js";
import { state } from "./store";
import { lsGet, lsSet } from "./util";

const SEEN_KEY = "tessera.notes.seen";
/** The newest note time this device has shown in the list (server clock). */
const [seenUpTo, setSeenUpTo] = createSignal<number | null>(lsGet<number | null>(SEEN_KEY, null));

/** Notes agents wrote or changed since the list was last looked at here, but for those opened since. */
export const unseenNotes = createRoot(() =>
  createMemo(() => {
    if (!state.notesLoaded) return 0;
    const seen = seenUpTo();
    // First run on this device: nothing is news yet.
    if (seen === null) return 0;
    return Object.values(state.notes).filter((n) => !n.by_user && !n.archived && n.updated_at > Math.max(seen, n.owner_opened_at ?? 0)).length;
  }),
);

// First time this device sees the library: what is there already isn't news.
createRoot(() =>
  createEffect(() => {
    if (state.notesLoaded && seenUpTo() === null) markNotesSeen();
  }),
);

/** Where the news shown at the last look started (what agents wrote since stays easy to find there). */
let seenBefore: number | null = null;
/** Notes agents changed after this time are news for the list being opened now (null: none). */
export const newSince = () => (unseenNotes() > 0 ? seenUpTo() : seenBefore);

/** The list is on screen: what it shows isn't news any more. */
export function markNotesSeen() {
  if (!state.notesLoaded) return;
  const newest = Object.values(state.notes).reduce((m, n) => Math.max(m, n.updated_at), 0);
  const seen = seenUpTo();
  if (seen !== null && newest <= seen) return;
  seenBefore = seen;
  setSeenUpTo(Math.max(newest, seen ?? 0));
  lsSet(SEEN_KEY, Math.max(newest, seen ?? 0));
}
