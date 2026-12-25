// A chat that looks live (working, just started, streaming) is checked
// against the server when it has heard nothing for a while, and at once when
// the app comes back to the front. Events can go missing without the
// connection dropping: the server skips events for a client that falls behind,
// a phone's web view can miss them while in the background, and a snapshot can
// cross paths with a turn's last events. Nothing else would correct the
// screen then; the activity line would stay up with its clock stopped.
import { backend } from "./backend";
import { isBusy, loadSession, resyncOpen, state, type SessionState } from "./store";

/** Silence after which a live chat is checked (a model may legitimately take longer to answer). */
export const QUIET_MS = 15_000;
const TICK_MS = 5_000;

const heard = new Map<string, number>();
const checked = new Map<string, number>();
/** The server's last seq a gap was filled at, so an item this device never shows can't cause reload after reload. */
const filled = new Map<string, number>();
/** Chats this device saw working, so only the end of a turn (not a rename or a model change) is checked. */
const working = new Set<string>();

backend.onEvent((e) => {
  const id = "session_id" in e ? e.session_id : e.type === "session_updated" ? e.session.id : undefined;
  if (id) heard.set(id, Date.now());
  // A turn that ended: its items should all be here by now (they come just before).
  if (e.type === "session_updated") {
    if (isBusy(e.session)) working.add(e.session.id);
    else if (working.delete(e.session.id)) fillGap(e.session.id, 1_500);
  }
});

const newest = (s: SessionState) => (s.entries.length ? s.entries[s.entries.length - 1].seq : 0);

/**
 * A chat that is done and says it holds more than this device shows (an item lost on the way) catches up by
 * itself, a moment later, rather than keep the answer hidden until the chat is opened again.
 */
function fillGap(id: string, wait: number) {
  setTimeout(() => {
    const s = state.sessions[id];
    if (!s?.loaded || isBusy(s.info) || state.conn.state !== "connected") return;
    const want = s.info.last_seq ?? 0;
    if (want <= newest(s) || filled.get(id) === want) return;
    filled.set(id, want);
    void loadSession(id, true).catch(() => { if (filled.get(id) === want) filled.delete(id); });
  }, wait);
}

const looksLive = (s: SessionState) => isBusy(s.info) || (!!s.streaming && !s.streaming.ended);

/** Check live chats that went quiet (`now`: all of them, e.g. back from the background). */
export function checkLive(now = false) {
  if (state.conn.state !== "connected" || !state.ready) return;
  // Idle metadata may be stale too if an entire turn was missed while asleep.
  // One fetch on resume for open panes, never periodic polling of idle chats.
  if (now) { void resyncOpen(); return; }
  const t = Date.now();
  for (const s of Object.values(state.sessions)) {
    if (!s?.loaded || !looksLive(s)) continue;
    const id = s.info.id;
    const last = Math.max(heard.get(id) ?? 0, checked.get(id) ?? 0, s.turnStart ?? 0, s.streaming?.startedAt ?? 0);
    if (!now && t - last < QUIET_MS) continue;
    checked.set(id, t);
    void loadSession(id, true).catch(() => {});
  }
}

let started = false;
/** Start watching (once; the first chat on screen does it). */
export function watchLiveness() {
  if (started) return;
  started = true;
  setInterval(() => {
    if (document.visibilityState === "visible") checkLive();
  }, TICK_MS);
  // Some app web views report focus without a visibility change. Coalesce
  // both signals so waking a phone still fetches each open chat only once.
  let resume: ReturnType<typeof setTimeout> | undefined;
  const foreground = () => {
    clearTimeout(resume);
    resume = setTimeout(() => { if (document.visibilityState === "visible") checkLive(true); }, 150);
  };
  document.addEventListener("visibilitychange", foreground);
  window.addEventListener("focus", foreground);
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) foreground();
  });
}
