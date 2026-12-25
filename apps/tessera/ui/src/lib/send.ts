// What you send is in the chat at once, in your own words, and stays there until the server has it:
// through a minute without a network, an hour, or the app being closed. This is the tap on Send, there
// from the start. ./outbox.ts hands the messages over and keeps them on this device meanwhile.
import { unwrap } from "solid-js/store";
import type { SessionInfo } from "../proto/SessionInfo";
import { onDemand } from "./onDemand";
import { newSessionState, onBootstrapped, setState, state, unsent, type PendingSend, type StartingChat } from "./store";
import { lsGet, uid } from "./util";
import { focusComposer, paneReplacement, workspace } from "./workspace";

export type Message = Pick<PendingSend, "content" | "files" | "delivery" | "voice" | "paneId" | "goal" | "edits">;
/** Said aloud: the talk may be over before it goes out (`guard` throws then), and waits until it has. */
export interface Talk { guard: () => void; created?: (id: string) => void }

export const outbox = onDemand(() => import("./outbox"));
export const talks = new Map<string, Talk & { done: () => void; failed: (e: unknown) => void }>();

/** What this device keeps for the server comes back into its chats. */
export const restoreUnsent = () => {
  const box = outbox.get();
  if (box) void box.restore();
  else if (lsGet("tessera.unsent", 0)) void outbox.load();
};
/** Signed out of a server: nothing of it stays. Paired with it anew (`to`): what waited goes there. */
export const moveUnsent = (from: string, to?: string) => void outbox.load().then((box) => box?.move(from, to));
// It could not be loaded without a network, and there is one now.
onBootstrapped(() => { if ([state.sessions, state.starting].some((l) => Object.values(l).some(unsent))) void outbox.load(); });

/** A chat, or one the server has yet to make: where it is in the store. */
export const place = (id: string) => (state.starting[id] ? "starting" : "sessions") as "sessions";

/** Put a message into its chat and see that it arrives. Only a talk waits for that. */
export function sendMessage(chatId: string, message: Message, talk?: Talk): Promise<void> {
  return new Promise((done, failed) => {
    const p: PendingSend = { ...message, id: uid() + uid(), at: Date.now(), waits: state.conn.state !== "connected" };
    if (talk) talks.set(p.id, { ...talk, done, failed });
    else done();
    setState(place(chatId), chatId, "pending", (l) => [...l, p]);
    const box = outbox.get();
    if (box) void box.pump(chatId);
    else void outbox.load().then((loaded) => loaded || failed(new Error("No connection")));
  });
}

/** The new chat a tile is about to show: its first message is written, the server has yet to make it. */
export function startingIn(paneId: string): StartingChat | undefined {
  const pane = workspace.panes[paneId], c = pane?.content;
  if (c?.type === "chat" && !c.sessionId) return Object.values(state.starting).find(({ start }) => start.paneId === paneId && start.revision === paneReplacement(pane));
}

/** Start the chat a new-chat tile is for with a message, or add one to it. `focus`: the message box had it. */
export function startChat(paneId: string, message: Message, talk?: Talk, focus?: boolean): Promise<void> {
  const pane = workspace.panes[paneId], c = pane?.content;
  if (c?.type !== "chat" || c.sessionId) throw new Error("This tile no longer shows a new chat.");
  let key = startingIn(paneId)?.info.id;
  if (!key) {
    key = uid("new:");
    const draft = { ...unwrap(c.draft) };
    const info = { id: key, kind: "chat", title: "", status: "idle", bot_id: draft.botId, private: !!draft.private, members: [], last_seq: 0, created_at: Date.now(), updated_at: Date.now() } as unknown as SessionInfo;
    setState("starting", key, { ...newSessionState(info), loaded: true, start: { paneId, revision: paneReplacement(pane), draft } });
  }
  const sent = sendMessage(key, message, talk);
  // The message box moved from the middle of the tile to its end.
  if (focus && document.activeElement === document.body && workspace.focused() === paneId) focusComposer(paneId, true);
  return sent;
}
