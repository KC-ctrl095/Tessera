// Higher-level user actions shared by the sidebar, pane headers, slash
// commands and the command palette.
import { newChatFreedom, serverPermission } from "./freedom";
import type { ModelRef } from "../proto/ModelRef";
import type { PermissionMode } from "../proto/PermissionMode";
import type { ThinkingLevel } from "../proto/ThinkingLevel";
import type { Job } from "../proto/Job";
import type { SessionInfo } from "../proto/SessionInfo";
import type { MenuItem } from "../components/primitives";
import { otherWork, stopWords, subagentParts } from "../components/chat/SubagentGate";
import { readSecrets } from "./saved";
import { outbox, startingIn } from "./send";
import { api, botById, chatInfo, defaultModel, findModel, isBusy, noAi, serverGeneration, startFolder, state, upsertSession, setState } from "./store";
import { muted } from "./inboxState";
import { clampThinking, thinkingOptions } from "./thinking";
import { RpcError } from "./transport";
import { browseDir, confirmDialog, promptDialog, toast, toastError } from "./ui";
import { closePane, focusComposer, hasRoom, isPrivatePane, newChat, type NewChatDraft, openBeside, openPane, paneReplacement, paneShowing, place, setPaneContent, signInGeneration, updateChatDraft, workspace, workspaceServer } from "./workspace";

export interface PaneSettings {
  model: ModelRef | null;
  thinking: ThinkingLevel;
  permission: PermissionMode;
  cwd: string;
  /** Fast mode is on (it only applies when the model offers it, see `fastAvailable`). */
  fast: boolean;
  daybreak: boolean;
  /** The agent may start subagents (on unless turned off for this chat). */
  subagents: boolean;
}

/** A dialog's answer only applies to the chat the user opened it from. */
function samePane(paneId: string) {
  const server = workspaceServer(), generation = signInGeneration();
  const pane = workspace.panes[paneId], revision = pane && paneReplacement(pane), sid = paneSessionId(paneId);
  return () => !!pane && workspaceServer() === server && signInGeneration() === generation &&
    workspace.panes[paneId] === pane && paneReplacement(pane) === revision && paneSessionId(paneId) === sid;
}

/** Effective settings for a pane: the session's, or the pending new-chat draft. */
export function paneSettings(paneId: string): PaneSettings {
  const p = workspace.panes[paneId];
  const c = p?.content;
  if (c?.type === "chat" && c.sessionId) {
    const s = state.sessions[c.sessionId];
    if (s) return { model: s.info.model, thinking: s.info.thinking, permission: s.info.permission, cwd: s.info.cwd, fast: !!s.info.fast, daybreak: !!s.info.daybreak, subagents: s.info.subagents !== false };
  }
  return draftSettings(c?.type === "chat" ? c.draft : undefined);
}
/** What a new chat starts with. */
export function draftSettings(d: NewChatDraft | undefined): PaneSettings {
  const bot = botById(d?.botId);
  const model = d?.model ?? bot?.model ?? defaultModel();
  const info = findModel(model);
  // Like the server: the bot's level, else the one last picked for this model.
  const want = d?.thinking ?? bot?.thinking ?? info?.last_thinking ?? info?.default_thinking ?? "auto";
  return {
    model,
    thinking: clampThinking(want, thinkingOptions(info), info?.default_thinking),
    permission: d?.permission ?? bot?.permission ?? newChatFreedom(),
    cwd: d?.cwd ?? bot?.cwd ?? "",
    fast: !!d?.fast,
    daybreak: !!d?.daybreak,
    subagents: d?.subagents !== false,
  };
}

export function paneSessionId(paneId: string): string | null {
  const c = workspace.panes[paneId]?.content;
  return c?.type === "chat" ? c.sessionId : null;
}

export async function patchPane(
  paneId: string,
  patch: { model?: ModelRef; thinking?: ThinkingLevel; permission?: PermissionMode; cwd?: string; fast?: boolean; subagents?: boolean },
) {
  const sid = paneSessionId(paneId);
  if (!sid) {
    // A new chat: keep the chosen thinking level valid for the chosen model
    // (the level last picked for that model wins, as when a chat switches).
    const c = workspace.panes[paneId]?.content;
    const d = c?.type === "chat" ? c.draft : undefined;
    if (patch.model && d?.thinking && !patch.thinking) {
      const info = findModel(patch.model);
      patch = { ...patch, thinking: clampThinking(info?.last_thinking ?? d.thinking, thinkingOptions(info), info?.default_thinking) };
    }
    if (patch.model) {
      const programs = findModel(patch.model)?.cyber_access_programs;
      if (!["standard", "daybreak_blue"].every((p) => programs?.includes(p))) updateChatDraft(paneId, { daybreak: false });
      // Nothing was chosen yet: the first model somebody picks is what every new chat uses.
      if (noAi() && !state.server?.default_model) {
        setState("server", "default_model", patch.model);
        api.setDefaultModel(patch.model).catch(toastError);
      }
    }
    updateChatDraft(paneId, patch);
    return;
  }
  try {
    upsertSession(await api.updateSession(sid, patch));
  } catch (e) {
    toastError(e, "Could not update chat");
  }
}

export async function renameSession(id: string, title?: string) {
  const next =
    title ??
    (await promptDialog({ title: "Rename chat", value: chatInfo(id)?.title ?? "", placeholder: "Chat title", confirmLabel: "Rename", required: true }));
  if (next == null || !next.trim()) return;
  try {
    upsertSession(await api.updateSession(id, { title: next.trim() }));
  } catch (e) {
    toastError(e, "Rename failed");
  }
}

export async function forkAndOpen(id: string, atSeq?: number) {
  try {
    const info = await api.forkSession(id, atSeq);
    upsertSession(info);
    // How long the copied answers thought is known only here.
    setState("sessions", info.id, "thinkMs", Object.fromEntries(Object.entries(state.sessions[id].thinkMs).filter(([seq]) => +seq <= info.last_seq)));
    openBeside({ type: "chat", sessionId: info.id }, paneShowing(id));
  } catch (e) {
    toastError(e, "Couldn't branch the chat");
  }
}

export async function setPinned(id: string, pinned: boolean) {
  try {
    upsertSession(await api.updateSession(id, { pinned }));
  } catch (e) {
    toastError(e);
  }
}

export async function setArchived(id: string, archived: boolean, quiet = false) {
  try {
    const chat = await api.updateSession(id, { archived });
    upsertSession(chat);
    if (!quiet) {
      toast({
        level: "info",
        message: `${archived ? "Archived" : "Restored"} “${chat.title || botById(chat.bot_id)?.name || "Untitled chat"}”`,
        action: { label: "Undo", run: () => void setArchived(id, !archived, true) },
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

export async function deleteSession(id: string): Promise<boolean> {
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
    await api.deleteSession(id);
    outbox.get()?.dropAll(id);
    return true;
  } catch (e) {
    toastError(e, "Delete failed");
    return false;
  }
}

/** Something goes on in it: a turn, helpers it waits for, or only a command in the background. */
export const goesOnIn = (s: SessionInfo) => isBusy(s) || !!s.now?.waits || otherWork(s).length > 0;

/** Its notifications, on every device: off, or on again. */
export const muteItem = (s: SessionInfo) => {
  const off = muted().includes(s.id);
  return { label: off ? "Unmute" : "Mute", icon: off ? "bell" as const : "bellOff" as const, onSelect: () => void import("./notificationInbox").then((m) => m.toggleMute(s)) };
};

/**
 * What can be done with a chat: the same entries, words and order wherever its
 * menu opens (a row, a held finger, a right click, its name). A place adds only
 * what makes sense there. `rename`: a tile's header edits the name in place.
 */
export const chatMenuItems = (s: SessionInfo, rename: () => void = () => void renameSession(s.id)): MenuItem[] => {
  const remove: MenuItem = { label: "Delete…", icon: "trash", danger: true, onSelect: () => void deleteSession(s.id) };
  // A private chat is kept nowhere: it can only go.
  if (s.private) return [remove];
  return [
    ...(goesOnIn(s) ? [{ label: stopWords(s), icon: "stop" as const, onSelect: () => void abortSession(s.id) }] : []),
    { label: "Rename", icon: "pencil", onSelect: rename },
    // Neither the archive nor a helper's own page is in the list with the pins.
    ...(s.archived || s.kind === "subagent" ? [] : [{ label: s.pinned ? "Unpin" : "Pin", icon: "pin" as const, onSelect: () => void setPinned(s.id, !s.pinned) }, muteItem(s)]),
    ...(s.kind === "channel" ? [] : [{ label: "Branch", icon: "fork" as const, onSelect: () => void forkAndOpen(s.id) }]),
    { label: s.archived ? "Restore" : "Archive", icon: "archive", onSelect: () => void setArchived(s.id, !s.archived) },
    { separator: true },
    remove,
  ];
};

const confirmPrivateDelete = () =>
  confirmDialog({
    title: "Delete this private chat?",
    body: "Deleting this private chat removes it from Tessera and it can’t be recovered.",
    confirmLabel: "Delete",
    danger: true,
  });

/** A new private chat, placed like any other (or in `pane`). */
export function newPrivateChat(opts: { pane?: string } = {}) {
  const content = { type: "chat" as const, sessionId: null, draft: { private: true } };
  if (opts.pane) {
    setPaneContent(opts.pane, content);
    return opts.pane;
  }
  return hasRoom() ? openPane(content) : place(content, { newPane: true });
}

/**
 * Close a tile. A private chat is deleted on the server first (after
 * confirming), because closing it is the only way back to it being gone.
 */
export async function requestClosePane(paneId: string | null = workspace.focused()) {
  if (!paneId) return;
  if (!(await leavePrivate(paneId))) return;
  closePane(paneId);
}

/** A fresh chat in this tile, in place of what it showed (a private chat goes, as when closed). */
export async function replaceWithNewChat(paneId: string | null = workspace.focused(), botId?: string) {
  if (!paneId) return;
  if (!(await leavePrivate(paneId))) return;
  newChat({ pane: paneId, botId });
  focusComposer();
}

/** A private chat leaving its tile is deleted (after asking); false when the user keeps it. */
async function leavePrivate(paneId: string): Promise<boolean> {
  if (!isPrivatePane(paneId)) return true;
  const c = workspace.panes[paneId]?.content;
  const sid = c?.type === "chat" ? c.sessionId : null;
  if (!sid || !state.sessions[sid]) {
    const waiting = startingIn(paneId);
    if (waiting) outbox.get()?.dropAll(waiting.info.id);
    return true;
  }
  const current = samePane(paneId);
  if (!(await confirmPrivateDelete()) || !current()) return false;
  try {
    await api.deleteSession(sid);
    outbox.get()?.dropAll(sid);
    return true;
  } catch (e) {
    toastError(e, "Delete failed");
    return false;
  }
}

/** End the goal of a chat. */
export async function endGoal(id: string) {
  try {
    upsertSession(await api.setGoal(id, ""));
    toast({ level: "info", message: "Goal ended", timeout: 1600 });
  } catch (e) {
    toastError(e, "Could not end the goal");
  }
}

export async function compactSession(id: string, instructions?: string) {
  try {
    await api.compact(id, instructions);
  } catch (e) {
    toastError(e, "Compaction failed");
  }
}

export async function abortSession(id: string, scope: "chat" | "turn" | "all" = "chat") {
  const server = serverGeneration();
  // (An older server knows only one stop, for all of it.)
  const request = scope === "chat" || !state.server?.scoped_stop ? "abort" : scope === "all" ? "abort_all" : "abort_turn";
  try {
    await api.abort(id, request);
  } catch (e) {
    if (request === "abort_turn" && e instanceof RpcError && e.code === "busy" && e.reason === "stop_all_required") {
      if (server === serverGeneration() && await (await subagentParts.load())?.confirmStopAll(server, id) && server === serverGeneration()) await abortSession(id, "all");
      return;
    }
    toastError(e, "Could not stop");
  }
}

/** (True: one was chosen.) */
export async function chooseCwd(paneId: string) {
  const current = samePane(paneId);
  const cur = paneSettings(paneId).cwd || startFolder() || "/";
  const path = await browseDir(cur, "Starting folder");
  if (!path || !current()) return false;
  await patchPane(paneId, { cwd: path });
  return true;
}

const YOLO_ACTIONS = "Runs commands, changes files and uses the internet without asking";
export const YOLO_HELP = `${YOLO_ACTIONS}. What would wipe the computer and the files that hold your passwords stay locked. Changes to Tessera’s own settings and computers set to ask still ask you. On a server that can’t protect commands fully it works like Ask me`;
const READ_ONLY_HELP = "Reads and searches, but can’t edit files or run commands";

/** Permission modes as users see them. `auto` is shown as YOLO. */
export const PERMISSIONS: { value: PermissionMode; label: string; short: string; desc: string; icon: "shield" | "shieldOff" | "hand" | "eye" }[] = [
  { value: "default", label: "Default", short: "Asks before risky actions", desc: "Works on its own and asks when an action is judged risky", icon: "shield" },
  { value: "ask", label: "Ask me", short: "Also asks before edits and commands", desc: "Also asks before ordinary file edits and commands", icon: "hand" },
  { value: "auto", label: "YOLO", short: YOLO_ACTIONS, desc: YOLO_HELP, icon: "shieldOff" },
  { value: "read_only", label: "Read-only", short: READ_ONLY_HELP, desc: READ_ONLY_HELP, icon: "eye" },
];

/** Options for a permission picker; YOLO is styled as a warning. */
export const permissionOptions = () => PERMISSIONS.map((p) => ({ value: p.value, label: p.label, icon: p.icon, warn: p.value === "auto" }));

export const permissionInfo = (m: PermissionMode) => PERMISSIONS.find((p) => p.value === m) ?? PERMISSIONS[0];

/** Parse a user-typed mode ("yolo", "read-only", …). */
export function parsePermission(s: string): PermissionMode | null {
  const v = s.trim().toLowerCase().replace(/[\s-]/g, "_");
  if (v === "yolo") return "auto";
  if (v === "ask_me" || v === "askme") return "ask";
  const p = PERMISSIONS.find((x) => x.value === v || x.label.toLowerCase().replace(/[\s-]/g, "_") === v);
  return p?.value ?? null;
}

/** What YOLO means, before it goes on for `what` ("this chat"). Resolves true when it may be applied. */
export async function confirmYolo(mode: PermissionMode, what: string): Promise<boolean> {
  return mode !== "auto" || confirmDialog({
    title: `Turn on YOLO for ${what}?`,
    body: "YOLO works without asking you: it runs commands, changes and deletes files, and uses the internet and your saved passwords. What would wipe the computer stays blocked." +
      (serverPermission(mode) === "ask" ? " For now this server still asks before each command: it can’t protect them fully." : ""),
    confirmLabel: "Turn on YOLO",
    danger: true,
  });
}

/** Chats where YOLO was explained and went on. In memory only: after a restart it is explained again. */
const yoloKnown = new Set<string>();

/**
 * Set a tile's permission mode. YOLO asks the first time in each chat; false
 * when the person said no to it. `seen`: where it is switched shows it already.
 */
export async function setPanePermission(paneId: string, mode: PermissionMode, seen = false): Promise<boolean> {
  const current = samePane(paneId);
  const chat = paneSessionId(paneId);
  const asks = mode === "auto" && paneSettings(paneId).permission !== mode && !(chat && yoloKnown.has(chat));
  if (asks && !(await confirmYolo(mode, "this chat"))) return !current();
  if (!current()) return true;
  await patchPane(paneId, { permission: mode });
  if (mode !== "auto" || paneSettings(paneId).permission !== mode) return true;
  if (chat) yoloKnown.add(chat);
  if (!asks && !seen) toast({ level: "warning", message: serverPermission(mode) === "ask" ? "YOLO is on, but this server still asks before each command." : "YOLO is on: it works without asking you.", timeout: 2600 });
  return true;
}

export async function toggleYolo(paneId: string): Promise<boolean> {
  return setPanePermission(paneId, paneSettings(paneId).permission === "auto" ? "default" : "auto");
}

export async function setChannelMembers(sessionId: string, members: string[]) {
  try {
    upsertSession(await api.updateSession(sessionId, { members }));
  } catch (e) {
    toastError(e, "Could not update members");
  }
}

/** Change a tile's model (a new chat keeps its thinking choice valid). */
export async function setPaneModel(paneId: string, model: ModelRef) {
  await patchPane(paneId, { model });
}


/** The tile's model offers fast mode (priority processing). */
export const fastAvailable = (paneId: string) => !!findModel(paneSettings(paneId).model)?.fast;

/** Turn fast mode on or off for a tile's chat (or its new chat). */
export async function setPaneFast(paneId: string, on: boolean) {
  const model = findModel(paneSettings(paneId).model);
  if (on && !model?.fast) {
    toast({ level: "info", message: `${model?.name ?? "This model"} has no fast mode.`, timeout: 2600 });
    return;
  }
  await patchPane(paneId, { fast: on });
  // Claude Code's fast mode is paid from the account's usage credits, outside the plan.
  const claude = state.providers.some((p) => p.id === model?.provider && p.kind === "claude_code");
  const msg = !on ? "Fast mode off." : claude ? "Fast mode on: quicker replies, paid from your Claude usage credits (not your plan)." : "Fast mode on: quicker replies, uses more credits.";
  toast({ level: "info", message: msg, timeout: claude && on ? 4000 : 2200 });
}

/** Let the agent start subagents in this chat, or not. */
export async function setPaneSubagents(paneId: string, on: boolean) {
  await patchPane(paneId, { subagents: on });
}

// ── scheduled tasks ──────────────────────────────────────────────────────

export const runJobNow = (j: Job): Promise<boolean> => import("./jobActions").then((m) => m.runJobNow(j));
export const deleteJob = (j: Job): Promise<boolean> => import("./jobActions").then((m) => m.deleteJob(j));
