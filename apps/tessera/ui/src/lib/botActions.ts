// Bot and channel changes from their editors and the Bots sidebar.
import type { Bot } from "../proto/Bot";
import { api, setState, state, upsertSession } from "./store";
import { confirmDialog, toastError } from "./ui";
import { openSession } from "./workspace";

export async function saveBot(bot: Bot): Promise<Bot> {
  const saved = await api.saveBot(bot);
  const i = state.bots.findIndex((b) => b.id === saved.id);
  if (i >= 0) setState("bots", i, saved);
  else setState("bots", (l) => [...l, saved]);
  return saved;
}

export async function deleteBot(bot: Bot): Promise<boolean> {
  // (The server keeps its tasks, switched off: without the bot they would run with more than it was allowed.)
  const on = state.jobs.filter((j) => j.bot_id === bot.id && j.enabled);
  const paused = on.length === 1 ? `Its schedule “${on[0].name}” is paused until you choose who runs it. `
    : on.length ? `Its ${on.length} schedules are paused until you choose who runs them: ${on.slice(0, 3).map((j) => `“${j.name}”`).join(", ")}${on.length > 3 ? ` and ${on.length - 3} more` : ""}. ` : "";
  const ok = await confirmDialog({
    title: `Delete ${bot.name}?`,
    body: `${paused}Its past chats stay in your history.`,
    confirmLabel: "Delete bot",
    danger: true,
  });
  if (!ok) return false;
  try {
    await api.deleteBot(bot.id);
    setState("bots", (l) => l.filter((b) => b.id !== bot.id));
    return true;
  } catch (e) {
    toastError(e, "Delete failed");
    return false;
  }
}

export async function createChannel(title: string, members: string[], opts: { newPane?: boolean } = {}) {
  const info = await api.createChannel(title, members);
  upsertSession(info);
  setState("sessions", info.id, "loaded", true);
  openSession(info.id, { newPane: opts.newPane ?? true });
  return info;
}
