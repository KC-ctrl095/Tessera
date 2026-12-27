// Hands over what was written here (./send.ts), in the order it was written, and keeps it on this device
// until the server has it. A message arrives once: a chat takes its ID a single time, and what waited is
// looked for in the chat first. Without an answer it goes again with the next connection. Only a no from
// the server stops it; then it says why, where it stands.
import { batch, createEffect, createRoot, createSignal, untrack } from "solid-js";
import { produce, unwrap } from "solid-js/store";
import type { PermissionMode } from "../proto/PermissionMode";
import type { SessionInfo } from "../proto/SessionInfo";
import type { ThinkingLevel } from "../proto/ThinkingLevel";
import { confirmPrivateDelete, draftSettings } from "./actions";
import { setKept } from "./chatState";
import { tileParts } from "./dragState";
import { typedText } from "./images";
import { keptHere, wasKept } from "./keptHere";
import { native } from "./native";
import { readSecrets } from "./saved";
import { place, startingIn, talks } from "./send";
import { CHAT_DELETED, api, botById, chatInfo, loadSession, newSessionState, onBootstrapped, onServerReset, removeSessionLocal, serverGeneration, setState, state, unsent, upsertSession, type PendingSend, type SessionState, type StartingChat } from "./store";
import { RpcError } from "./transport";
import { confirmDialog, errorMessage, promptDialog, toast, toastError } from "./ui";
import { lsGet, lsSet } from "./util";
import { carryDraft, draftIdentity, openPane, paneReplacement, quietly, setPaneContent, workspace, workspaceServer } from "./workspace";

const chat = (id: string): SessionState | undefined => state.starting[id] ?? state.sessions[id];
const waiting = (chatId: string, id: string) => chat(chatId)?.pending.find((p) => p.id === id);
const queued = (chatId: string, id: string) => chat(chatId)?.queued.some((q) => q.client_id === id);
const mark = (chatId: string, id: string, patch: Partial<PendingSend>) =>
  waiting(chatId, id) && setState(place(chatId), chatId, "pending", (p) => p.id === id, patch);
const settle = (id: string, e?: unknown) => {
  const talk = talks.get(id);
  talks.delete(id);
  if (talk) e ? talk.failed(e) : talk.done();
};

// ── kept on this device ──────────────────────────────────────────────────

interface Kept {
  id: string;
  server: string;
  /** The chat as it was: it can be shown, and says so, should the server not have it any more. */
  info: SessionInfo;
  start?: StartingChat["start"];
  message: PendingSend;
}
/** What a private chat says stays in memory, and so does everything where the browser keeps nothing. */
const memory = new Map<string, Kept>();
/** The messages with a copy, and the chat that is in it. */
const copies = new Map<string, string>();

const stored = keptHere("tessera-unsent", "messages", "id");

/** Whether it is safe on this device (or only in memory). */
async function save(record: Kept): Promise<boolean> {
  memory.set(record.id, record);
  if (record.info.private) return false;
  try {
    await stored("readwrite", (s) => s.put(record));
    memory.delete(record.id);
    lsSet("tessera.unsent", 1);
    return true;
  } catch (e) {
    console.warn("could not keep an unsent message", e);
    return false;
  }
}
async function forget(id: string) {
  memory.delete(id);
  try { lsSet("tessera.unsent", await stored("readwrite", (s) => { s.delete(id); return s.count(); }) || undefined); } catch { /* nothing is kept here */ }
}
/** (One that is just being written down is in both.) */
const allFor = async (server: string) =>
  [...new Map([...await stored<Kept[]>("readonly", (s) => s.getAll()).catch(() => []), ...memory.values()].map((k) => [k.id, k])).values()].filter((k) => k.server === server);

/** What waits for this server, in the order it was written. */
export const waitingFor = async (server: string) => (await allFor(server)).filter((k) => !k.message.sent).sort((a, b) => a.message.at - b.message.at);

/** The chats something was written in since the app was opened. */
const [minded, setMinded] = createSignal<string[]>([]);
/** The copies follow these chats: what waits there has one, what arrived or was taken away, wherever that was done, has none. */
createRoot(() => createEffect(() => {
  const left = new Set<string>();
  for (const chatId of minded()) {
    const s = chat(chatId) as StartingChat | undefined, as = chatId + (s?.start?.made ?? "");
    for (const p of s?.pending ?? []) if (!p.sent) {
      left.add(p.id);
      if (copies.get(p.id) === as) continue;
      copies.set(p.id, as);
      void save({ id: p.id, server: untrack(workspaceServer)!, info: unwrap(s!.info), start: unwrap(s!.start), message: unwrap(p) })
        .then((safe) => mark(chatId, p.id, { kept: safe }));
    }
  }
  for (const id of copies.keys()) if (!left.has(id)) {
    copies.delete(id);
    void forget(id);
  }
}));

/** A phone that is put away keeps trying as long as something waits here, and its notification says so. */
createRoot(() => createEffect((told: number) => {
  const count = minded().reduce((n, id) => n + (chat(id)?.pending.filter((p) => !p.sent && !p.refused).length ?? 0), 0);
  if (count !== told) void native("messages_unsent", { count }).catch(() => {});
  return count;
}, 0));

/** Signed out of a server: its messages go. Paired with it anew (`to`): they wait under its new name. */
export async function move(from: string, to?: string) {
  await (await import("./noteDrafts")).moveNotes(from, to);
  for (const k of await allFor(from)) await (to ? save({ ...k, server: to }) : forget(k.id));
  if (to) return restore();
  if (lsGet<{ server?: string }>("tessera.at", {}).server === from) lsSet("tessera.at", undefined);
  // What else this device remembers of it: by its name, and with the last server all that names a chat or a note.
  const last = state.config?.servers.every((s) => s.id === from);
  for (const key of Object.keys(localStorage)) if (key.startsWith("tessera.") && (key.endsWith(`.${from}`) || (last && REMEMBERED.test(key)))) localStorage.removeItem(key);
}
const REMEMBERED = /^tessera\.(mediaSizes|models|notes\..*|phone-assistant|visualHeights)$/;
/** What was written into notes goes the same way (./noteDrafts.ts), if there is any. */
const restoreNotes = async () => { if (await wasKept("tessera.unsentNotes", "tessera-notes")) await (await import("./noteDrafts")).restoreNotes(); };

/** Everything kept for the server is back where it was written, and on its way as soon as there is one. */
export async function restore() {
  const server = workspaceServer();
  if (!server) return;
  void restoreNotes();
  const list = await waitingFor(server);
  if (workspaceServer() !== server) return;
  batch(() => list.forEach(({ info, start, message }) => {
    const { id } = info;
    if (start) {
      const pane = workspace.panes[start.paneId];
      if (!state.starting[id]) setState("starting", id, { ...newSessionState(info), loaded: true, start: { ...start, revision: pane ? paneReplacement(pane) : 0 } });
    } else if (!state.sessions[id]) setState("sessions", id, newSessionState(info));
    if (waiting(id, message.id)) return;
    // It had arrived, only its answer had not.
    if (state.sessions[id]?.entries.some((e) => e.client_id === message.id)) return void forget(message.id);
    const { content, files, delivery, at, paneId, goal, edits } = message;
    setState(place(id), id, "pending", (l) => [...l, { id: message.id, content, files, delivery, at, paneId, goal, edits, waits: true }].sort((a, b) => a.at - b.at));
  }));
  pumpAll();
}

// ── taken back, or tried again ───────────────────────────────────────────

/** Take a message away: it has its place in the chat, or the person wants it back or gone. */
export function drop(chatId: string, id: string) {
  if (!waiting(chatId, id)) return;
  setState(place(chatId), chatId, "pending", (l) => l.filter((p) => p.id !== id));
  if (chat(chatId)!.pending.length) return;
  if (state.starting[chatId]) setState("starting", produce((d) => void delete d[chatId]));
  else if (state.sessions[chatId].deleted) removeSessionLocal(chatId);
}
export const dropAll = (chatId: string) => chat(chatId)?.pending.map((p) => p.id).forEach((id) => drop(chatId, id));

export function retry(chatId: string, id: string) {
  mark(chatId, id, { refused: undefined, waits: true });
  void pump(chatId);
}

// ── handing over ─────────────────────────────────────────────────────────

/** No answer is not a no. */
const unanswered = (e: unknown) => {
  const { code, reason } = (e ?? {}) as { code?: string; reason?: string };
  return code === "not_sent" || code === "transport" || code === "busy" || reason === "connection";
};
/** With the next connection, or in a moment if it is not the connection's fault. */
function later(chatId: string, id: string) {
  mark(chatId, id, { going: false, waits: true, voice: undefined });
  settle(id, new Error("No connection"));
  if (state.conn.state === "connected") setTimeout(pump, 3000, chatId);
}
function refuse(chatId: string, id: string, e: unknown) {
  const gone = (e as { code?: string } | null)?.code === "not_found";
  if (gone && state.sessions[chatId]) removeSessionLocal(chatId);
  mark(chatId, id, { going: false, refused: gone ? CHAT_DELETED : errorMessage(e) });
  settle(id, e);
}

const pumping = new Set<string>();
/** Hand over what waits in a chat, oldest first. What can't go now goes when the connection is back. */
export async function pump(chatId: string) {
  if (!minded().includes(chatId)) setMinded((l) => [...l, chatId]);
  if (pumping.has(chatId)) return;
  pumping.add(chatId);
  const server = serverGeneration();
  try {
    for (;;) {
      const next = chat(chatId)?.pending.find((p) => !p.sent && !p.refused);
      if (!next || state.conn.state !== "connected") return;
      const ok = state.starting[chatId] ? await open(chatId, next.id) : await hand(chatId, next);
      if (!ok || server !== serverGeneration()) return;
    }
  } finally {
    if (server === serverGeneration()) pumping.delete(chatId);
  }
}
function pumpAll() {
  for (const id in state.starting) void pump(id);
  for (const s of Object.values(state.sessions)) if (unsent(s)) void pump(s.info.id);
}

/** What the server takes at once: 50 MB of files, a third more as text. */
const MOST = (50 << 20) * 4 / 3;
export const tooLarge = (p: PendingSend) => [...p.files, ...p.content].reduce((n, f) => n + ("data" in f ? (f.data as string).length : 0), 0) > MOST;

/** One message to the server. False: not now, and nothing after it either. */
async function hand(chatId: string, p: PendingSend): Promise<boolean> {
  const { id } = p, server = serverGeneration();
  try {
    if (tooLarge(p)) throw new Error("Too large: 50 MB at most in one message");
    if (p.waits) {
      // It may have arrived when no answer did.
      await loadSession(chatId, true);
      if (server !== serverGeneration()) return false;
    }
    if (waiting(chatId, id) && !queued(chatId, id)) {
      mark(chatId, id, { going: true });
      const guard = () => talks.get(id)?.guard();
      if (p.edits) await (await import("./rewindAction")).sendEdited(chatId, p, guard);
      else if (p.goal) upsertSession(await api.setGoal(chatId, typedText(p.content, ""), id));
      else await api.send(chatId, p.content, p.delivery, p.files, p.voice, id, guard);
      if (server !== serverGeneration()) return false;
    }
  } catch (e) {
    if (server !== serverGeneration()) return false;
    if (waiting(chatId, id)) {
      if (unanswered(e)) {
        later(chatId, id);
        return false;
      }
      refuse(chatId, id, e);
      return true;
    }
  }
  settle(id);
  mark(chatId, id, { going: false, waits: false, sent: true });
  arrived(chatId, id);
  return true;
}
/**
 * Its row in the queue, or its place in the chat, may come after the answer, on a slow line long after it: a photo comes
 * back whole. What was sent stays on the screen until then. It goes once the server has nothing of it on its way any more
 * (all it had to say comes before its next answer) and nothing that got lost there.
 */
function arrived(chatId: string, id: string) {
  const server = serverGeneration(), there = () => server !== serverGeneration() || !waiting(chatId, id) || queued(chatId, id);
  setTimeout(async () => {
    if (there()) return;
    try {
      const { info } = await api.getSession(chatId, Number.MAX_SAFE_INTEGER);
      if (!there() && info.last_seq > (state.sessions[chatId]?.entries.at(-1)?.seq ?? 0)) await loadSession(chatId, true);
    } catch (e) {
      if (unanswered(e)) return arrived(chatId, id);
    }
    if (!there()) drop(chatId, id);
  }, 1000);
}

/** Make the chat a tile started, with the settings chosen there, and hand it its messages. */
async function open(key: string, first: string): Promise<boolean> {
  const { start: { paneId, draft: chosen, made } } = state.starting[key], server = serverGeneration();
  const here = () => startingIn(paneId)?.info.id === key;
  const same = () => server === serverGeneration() && !!state.starting[key];
  // As long as the tile shows it, the model and all else can be changed there.
  const c = here() ? workspace.panes[paneId].content : undefined;
  const draft = (c?.type === "chat" && c.draft) || chosen, want = draftSettings(draft);
  // A private chat lives in its tile. The tile went, and so does it.
  if (draft.private && !c) {
    dropAll(key);
    return false;
  }
  let info: SessionInfo;
  try {
    talks.get(first)?.guard();
    info = (made && state.sessions[made]?.info) || (draft.private
      ? await api.createSession({ model: draft.model ?? null, private: true })
      : await api.createSession({ cwd: draft.cwd || null, model: draft.model ?? null, title: null, botId: draft.botId ?? null }));
    if (!same()) return false;
    upsertSession(info);
    setState("sessions", info.id, "loaded", true);
    setState("starting", key, "start", "made", info.id);
    talks.get(first)?.created?.(info.id);
    if (draft.daybreak) upsertSession(await api.setSessionDaybreak(info.id, true));
    const patch: { thinking?: ThinkingLevel; permission?: PermissionMode; fast?: boolean; subagents?: boolean } = {};
    // Only send a thinking level the user actually picked; otherwise the
    // server starts where it would (the level last picked for the model, or
    // the model's default).
    if (draft.thinking && want.thinking !== info.thinking) patch.thinking = want.thinking;
    // A private chat has no file tools: its permission mode is moot.
    if (!draft.private && want.permission !== info.permission) patch.permission = want.permission;
    if (draft.fast && !info.fast) patch.fast = true;
    if (draft.subagents === false && info.subagents !== false) patch.subagents = false;
    if (Object.keys(patch).length) await api.updateSession(info.id, patch).then(upsertSession, (e) => {
      // Without an answer nobody knows what the chat may do: nothing is said in it yet.
      if (unanswered(e)) throw e;
      toastError(e);
    });
    if (!same()) return false;
  } catch (e) {
    if (!same()) return false;
    const list = state.starting[key].pending.filter((p) => !p.refused).map((p) => p.id);
    batch(() => list.forEach((id) => (unanswered(e) ? later : refuse)(key, id, e)));
    if (!unanswered(e) && !here()) toast({ level: "error", title: "Message not sent", message: errorMessage(e), action: { label: "Show", run: () => show(key) } });
    return false;
  }
  const { pending } = state.starting[key], shown = here(), box = draftIdentity(paneId);
  quietly(() => batch(() => {
    setMinded((l) => [...l, info.id]);
    setState("sessions", info.id, "pending", (l) => [...l, ...unwrap(pending)]);
    setState("starting", produce((d) => void delete d[key]));
    if (!shown) return;
    setPaneContent(paneId, { type: "chat", sessionId: info.id });
    carryDraft(box, draftIdentity(paneId));
  }));
  // A board the agent shows goes beside this chat, so publish the tile first.
  if (shown) await tileParts.get()?.syncLayoutNow();
  void pump(info.id);
  return false;
}

/** The tile a refused new chat was written in shows something else by now: a tile of its own. */
function show(key: string) {
  const start = state.starting[key]?.start;
  const paneId = start && openPane({ type: "chat", sessionId: null, draft: { ...unwrap(start.draft) } });
  if (paneId) setState("starting", key, "start", { paneId, revision: paneReplacement(workspace.panes[paneId]) });
}

// ── pressed without a network ────────────────────────────────────────────

const waiters: (() => void)[] = [];
/**
 * What is pressed without a network is done when that is back, and the chat's line says so meanwhile. Also when the line
 * broke before an answer came: only what may be done twice comes here.
 */
export async function keep<T>(id: string, what: string, act: () => Promise<T>): Promise<T> {
  const server = serverGeneration();
  for (;;) {
    if (state.conn.state !== "connected") {
      setKept((all) => ({ ...all, [id]: `${what} waits for the network` }));
      await new Promise<void>((back) => waiters.push(back));
      setKept(({ [id]: _, ...rest }) => rest);
      if (server !== serverGeneration()) throw new RpcError("not_sent", "Connection changed");
    }
    try { return await act(); }
    catch (e) { if (state.conn.state === "connected" || !unanswered(e)) throw e; }
  }
}
onBootstrapped(() => waiters.splice(0).forEach((back) => back()));

const change = (id: string, what: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) =>
  keep(id, what, async () => { const info = await api.updateSession(id, patch); upsertSession(info); return info; });

export async function renameChat(id: string, title?: string) {
  const next =
    title ??
    (await promptDialog({ title: "Rename chat", value: chatInfo(id)?.title ?? "", placeholder: "Chat title", confirmLabel: "Rename", required: true }));
  if (next == null || !next.trim()) return;
  try {
    await change(id, "New name", { title: next.trim() });
  } catch (e) {
    toastError(e, "Rename failed");
  }
}

export async function pinChat(id: string, pinned: boolean) {
  try {
    await change(id, pinned ? "Pin" : "Unpin", { pinned });
  } catch (e) {
    toastError(e);
  }
}

export async function archiveChat(id: string, archived: boolean, quiet = false) {
  try {
    const chat = await change(id, archived ? "Archive" : "Restore", { archived });
    if (!quiet) {
      toast({
        level: "info",
        message: `${archived ? "Archived" : "Restored"} “${chat.title || botById(chat.bot_id)?.name || "Untitled chat"}”`,
        action: { label: "Undo", run: () => void archiveChat(id, !archived, true) },
      });
    }
  } catch (e) {
    toastError(e);
  }
}

/** What was saved out of a chat stays when that goes. (Older servers don't know. A slow one isn't waited for.) */
async function staysOf(id: string) {
  const all = await Promise.race([readSecrets().catch(() => []), new Promise<[]>((r) => setTimeout(r, 300, []))]);
  const [first, ...more] = all.filter((s) => s.from === id && !s.chat);
  return first ? ` “${first.description || first.name}”${more.length ? ` and ${more.length} more stay` : " stays"} in Passwords & keys.` : "";
}

export async function deleteChat(id: string): Promise<boolean> {
  const s = chatInfo(id);
  const ok = s?.private
    ? await confirmPrivateDelete()
    : await confirmDialog({
        title: "Delete chat?",
        body: `“${s?.title || "Untitled chat"}” and its history will be permanently deleted.${await staysOf(id)}`,
        confirmLabel: "Delete",
        danger: true,
      });
  if (!ok) return false;
  try {
    // (By the time there is a network it may be gone, or somebody went on in it: that nobody meant.)
    const last = chatInfo(id)?.last_seq;
    await keep(id, "Delete", async () => {
      const now = chatInfo(id);
      if (now && now.last_seq !== last) throw new RpcError("conflict", `“${now.title || "Untitled chat"}” went on meanwhile`);
      return now && api.deleteSession(id);
    });
    dropAll(id);
    return true;
  } catch (e) {
    toastError(e, "Delete failed");
    return false;
  }
}

onBootstrapped(pumpAll);
onServerReset(() => {
  pumping.clear();
  copies.clear();
  setMinded([]);
  for (const id of [...talks.keys()]) settle(id, new Error("The server changed"));
});
// The first message of the day doesn't wait for a look at what is kept, unless something is.
if (lsGet("tessera.unsent", 0)) void restore();
else {
  pumpAll();
  void wasKept("tessera.unsent", "tessera-unsent").then((was) => was ? restore() : restoreNotes());
}
