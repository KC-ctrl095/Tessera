// `/rewind` and the palette's "Rewind to before your last message". Loads with them, not on the
// first screen.
import { openRewind, refusal } from "./rewind";
import { state } from "./store";
import { toast } from "./ui";

/** The latest message the user typed in a chat (what `/rewind` goes back to before). */
export function lastUserSeq(sessionId: string): number | null {
  const entries = state.sessions[sessionId]?.entries ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "user" && !e.author) return e.seq;
  }
  return null;
}

/** `/rewind` and the palette: back to before your last message. */
export async function rewindLast(sessionId: string | null | undefined, paneId: string | null) {
  const info = sessionId ? state.sessions[sessionId]?.info : undefined;
  const why = refusal(info);
  if (sessionId && !why && (!state.sessions[sessionId]?.loaded || (lastUserSeq(sessionId) === null && state.sessions[sessionId]?.hasOlderHistory))) {
    try { await import("./history").then((m) => m.historyUntilUser(sessionId)); }
    catch { toast({ level: "error", message: "Could not load earlier messages. Try again." }); return; }
  }
  const seq = sessionId && !why ? lastUserSeq(sessionId) : null;
  if (why || seq === null) {
    toast({ level: "info", message: why ?? "None of your messages to rewind to yet.", timeout: 2800 });
    return;
  }
  openRewind(sessionId!, seq, paneId);
}
