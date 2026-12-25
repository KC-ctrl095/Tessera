import type { Bot } from "../../proto/Bot";
import type { ServerInfo } from "../../proto/ServerInfo";

export const CHAT_ACCESS_TITLE = "Chats this bot can read";
export const CHAT_ACCESS_CHOICES: { value: "own" | "other"; label: string }[] = [
  { value: "own", label: "Its own chats and channels" },
  { value: "other", label: "Also my other non-private chats" },
];

export const supportsChatAccess = (server: ServerInfo | null | undefined, bot?: Bot) =>
  server?.bot_chat_access === true || typeof bot?.read_other_chats === "boolean";

export const chatAccessChoice = (bot: Bot) => (bot.read_other_chats ?? !bot.own_memory) ? "other" : "own";

export const PROFILE_HELP = "Let this bot read and update my profile.";

/** The bot's setting alone can rule recall out, but can't guarantee that a chat offers it. */
export const recallConfigured = (bot: Bot) => bot.tools !== "custom" || bot.allowed_tools.includes("recall");

export const readEarlierHelp = "Members can see earlier posts when they take a turn, including posts from before they joined. Bots allowed to read other chats can also look up this channel if their tools allow it.";
