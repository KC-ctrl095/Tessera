// Slash actions are only needed after a command is submitted.
import { chooseCwd, compactSession, fastAvailable, forkAndOpen, newPrivateChat, paneSettings, parsePermission, patchPane, renameSession, replaceWithNewChat, setPaneFast, setPanePermission, endGoal, toggleYolo } from "../../lib/actions";
import type { ModelInfo } from "../../proto/ModelInfo";
import type { ThinkingLevel } from "../../proto/ThinkingLevel";
import { pageTitle, showBesideChat } from "../../lib/boards";
import { checkBoardUrl, normalizeUrl } from "../../lib/boardUrls";
import { paneAction } from "../../lib/bus";
import { rewindLast } from "../../lib/rewindLast";
import { goalMessage } from "../../lib/images";
import { sendMessage, startChat } from "../../lib/send";
import { spawnTile } from "../../lib/spawn";
import { botByHandle, findModel, modelReady, noAi, type SessionState } from "../../lib/store";
import { shortLabel, thinkingLabel } from "../../lib/thinking";
import { openSetup, toast } from "../../lib/ui";
import { focusComposer, newChat, openBot, splitPane } from "../../lib/workspace";

/** Parse a user-typed level ("xhigh", "extra high", "none", "default"…). */
function parseThinking(s: string, model?: ModelInfo): ThinkingLevel | null {
  const v = s.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (!v) return null;
  const alias: Record<string, ThinkingLevel> = {
    auto: "auto",
    default: "auto",
    serverdefault: "auto",
    off: "off",
    none: "off",
    no: "off",
    minimal: "minimal",
    min: "minimal",
    low: "low",
    medium: "medium",
    med: "medium",
    high: "high",
    on: "high",
    xhigh: "xhigh",
    extrahigh: "xhigh",
    max: "max",
    maximum: "max",
  };
  if (alias[v]) return alias[v];
  const hit = model?.thinking?.find((o) => shortLabel(o.label).toLowerCase().replace(/[\s_-]+/g, "") === v);
  return hit?.level ?? null;
}

export async function runSlash(line: string, paneId: string, session: SessionState | undefined, privateChat: boolean): Promise<boolean> {
  const m = line.match(/^\/(\w+)\s*([\s\S]*)$/);
  if (!m) return false;
  const [, name, rawArgs] = m;
  const args = rawArgs.trim();
  const sid = session?.info.id;
  const needSession = () => {
    toast({ level: "info", message: "Send a message first. This chat has no history yet." });
    return true;
  };
  switch (name.toLowerCase()) {
    case "new":
      newChat({ newPane: true });
      return true;
    case "clear":
      await replaceWithNewChat(paneId);
      return true;
    case "private":
      newPrivateChat();
      return true;
    case "goal": {
      const clear = /^(clear|none|off|-)$/i.test(args);
      if (sid && clear) await endGoal(sid);
      // What was typed stands in the chat as any message does, and its agent begins.
      else if (args && !clear) {
        if (!sid && noAi() && !modelReady(paneSettings(paneId).model)) openSetup();
        else {
          const message = { content: [{ type: "text" as const, text: goalMessage(args) }], files: [], delivery: "steer" as const, paneId, goal: true };
          await (sid ? sendMessage(sid, message) : startChat(paneId, message, undefined, true));
        }
      }
      if (args) return true;
      // The plan shows in the conversation, with the turn that last changed it; alone, /goal opens it there.
      const t = session?.info.task;
      if (t?.goal?.trim() || t?.plan?.length || t?.done_criteria?.length) paneAction(paneId, "goal");
      else toast({ level: "info", message: "No goal yet. Type /goal and what this chat should achieve.", timeout: 4000 });
      return true;
    }
    case "compact":
      if (!sid) return needSession();
      await compactSession(sid, args || undefined);
      return true;
    case "model": {
      if (args) {
        const [provider, ...rest] = args.split("/");
        if (!provider || !rest.length) {
          toast({ level: "warning", message: "Use /model provider/model" });
          return true;
        }
        await patchPane(paneId, { model: { provider, model: rest.join("/") } });
      } else paneAction(paneId, "model");
      return true;
    }
    case "thinking": {
      const m = findModel(paneSettings(paneId).model);
      const v = args ? parseThinking(args, m) : null;
      const opts = m?.thinking ?? [];
      if (v && (!opts.length || opts.some((o) => o.level === v))) {
        await patchPane(paneId, { thinking: v });
        toast({ level: "info", message: `Thinking: ${shortLabel(thinkingLabel(v, m))}`, timeout: 1600 });
      } else if (args && m && !opts.length) toast({ level: "info", message: `${m.name} has no thinking modes.` });
      else if (args && v) toast({ level: "info", message: `${m?.name ?? "This model"} supports: ${opts.map((o) => shortLabel(o.label)).join(", ")}` });
      else paneAction(paneId, "thinking");
      return true;
    }
    case "permission":
    case "permissions": {
      const v = parsePermission(args);
      if (!v) paneAction(paneId, "permission");
      // "Cancel" leads back to where it was typed.
      else if (!(await setPanePermission(paneId, v))) focusComposer(paneId);
      return true;
    }
    case "yolo":
      if (!(await toggleYolo(paneId))) focusComposer(paneId);
      return true;
    case "fast": {
      if (!args) {
        if (fastAvailable(paneId) && session?.info.kind !== "channel") paneAction(paneId, "fast");
        else toast({ level: "info", message: "This chat’s model has no fast mode." });
      } else if (/^(on|yes|1|true)$/i.test(args)) await setPaneFast(paneId, true);
      else if (/^(off|no|0|false)$/i.test(args)) await setPaneFast(paneId, false);
      else toast({ level: "warning", message: "Fast mode unchanged. Use /fast on (yes, 1, true) or /fast off (no, 0, false)." });
      return true;
    }
    case "show": {
      if (!sid) return needSession();
      if (privateChat) {
        toast({ level: "info", message: "Private chats can't show whiteboards." });
        return true;
      }
      if (!args) {
        // An empty web page tile beside this one: type the address there.
        spawnTile("url");
        return true;
      }
      const c = checkBoardUrl(normalizeUrl(args));
      if (!c.ok) {
        toast({ level: "warning", message: c.reason });
        return true;
      }
      await showBesideChat(sid, pageTitle(c.url.toString()), { type: "url", url: c.url.toString() });
      return true;
    }
    case "split":
      splitPane("right", paneId);
      return true;
    case "bot": {
      const b = args ? botByHandle(args) : undefined;
      if (b) openBot(b.id, { newPane: true });
      else toast({ level: "info", message: args ? `No bot called @${args.replace(/^@/, "")}` : "Use /bot handle, or type @ in the command palette." });
      return true;
    }
    case "cwd":
      if (args) await patchPane(paneId, { cwd: args });
      else await chooseCwd(paneId);
      return true;
    case "branch":
    case "fork":
      if (!sid) return needSession();
      await forkAndOpen(sid);
      return true;
    case "rewind":
    case "undo":
      rewindLast(sid, paneId);
      return true;
    case "rename":
      if (!sid) return needSession();
      if (args) await renameSession(sid, args);
      else paneAction(paneId, "rename");
      return true;
    default:
      return false;
  }
}
