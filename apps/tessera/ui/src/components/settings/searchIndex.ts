// Static, public copy only. Loaded after someone types a Settings search.
import type { SettingsTarget } from "../../lib/ui";

export interface SettingEntry {
  target: SettingsTarget;
  label: string;
  help: string;
  home: string;
  aliases: readonly string[];
}

export const entries: readonly SettingEntry[] = [
  { target: { tab: "appearance", id: "look-theme" }, label: "Theme", home: "Appearance",
    help: "Dark, light or like this device.", aliases: ["dark mode", "light mode", "night mode", "black", "white", "bright"] },
  { target: { tab: "appearance", id: "look-text-size" }, label: "Text size", home: "Appearance",
    help: "Five sizes, for this device.", aliases: ["font size", "bigger text", "larger letters", "small print", "zoom", "readable"] },
  { target: { tab: "appearance", id: "look-accent" }, label: "Accent colour", home: "Appearance",
    help: "The colour of buttons and of what is chosen.", aliases: ["accent color", "colours", "colors", "highlight"] },
  { target: { tab: "appearance", id: "look-spacing" }, label: "Spacing", home: "Appearance",
    help: "Compact shows more at once.", aliases: ["compact", "density", "roomy", "tight", "more on the screen"] },
  { target: { tab: "appearance", id: "look-work" }, label: "Work in chats", home: "Appearance",
    help: "Hidden once it is done, one line, or every step with what commands print.",
    aliases: ["steps", "show steps", "always show steps", "steps open", "calls of tools", "commands", "answers only", "actions", "what it is doing", "see what the agent does", "command output"] },
  { target: { tab: "appearance", id: "help-suggestions" }, label: "Suggestions on new chats", home: "Appearance",
    help: "Three things to try, under the message box.", aliases: ["ideas", "examples", "tips for new chats"] },
  { target: { tab: "appearance", id: "look-tile-gaps" }, label: "Space between tiles", home: "Appearance · Tiles and files",
    help: "From none to wide.", aliases: ["tile gap", "margin", "grout"] },
  { target: { tab: "appearance", id: "look-tile-dim" }, label: "Dim other tiles", home: "Appearance · Tiles and files",
    help: "The tile you're in stands out.", aliases: ["darken tiles", "highlight tile"] },
  { target: { tab: "appearance", id: "look-tile-mouse" }, label: "Focus follows the mouse", home: "Appearance · Tiles and files",
    help: "Off: click a tile first.", aliases: ["mouse focus", "hover focus"] },
  { target: { tab: "appearance", id: "look-files" }, label: "Where files open", home: "Appearance · Tiles and files",
    help: "In a tile, a new window or this device's app.", aliases: ["open files", "file window"] },
  { target: { tab: "bots", id: "bot-chat-access" }, label: "Chats this bot can read", home: "Bots · Edit bot",
    help: "Its own chats and channels, or also your other chats. Never private chats.",
    aliases: ["read other chats", "bot history", "bot access", "chat access", "see my conversations", "look back", "recall", "separate memory"] },
  { target: { tab: "secrets", id: "saved-password-access" }, label: "Who can use saved passwords & keys?", home: "Passwords & keys",
    help: "Choose a saved login or key to see which chats, bots and computers can use it.",
    aliases: ["password access", "password", "delete password", "login", "token", "credential", "api key", "give bot a password"] },
  { target: { tab: "safety", id: "new-chat-permission" }, label: "How much freedom should new chats get?", home: "Privacy & safety",
    help: "Set when new chats ask before acting. Shared on all devices once the server has a choice.", aliases: ["permission mode", "approval", "ask me", "yolo", "read only", "default permission"] },
  { target: { tab: "commands", id: "sec-sandbox" }, label: "Sandbox for commands", home: "Privacy & safety · What commands can reach",
    help: "Whether commands are kept away from Tessera's keys, logins and chats.", aliases: ["sandbox", "command approval", "landlock", "strict", "automatic protection"] },
  { target: { tab: "commands", id: "extra-server-folders" }, label: "Extra folders", home: "Privacy & safety · What commands can reach",
    help: "Folders on this server that agents may use besides each chat's own.", aliases: ["allowed folders", "extra server folders", "write access", "folder allowlist"] },
  { target: { tab: "commands", id: "server-terminal-access" }, label: "Allow server terminals in the Tessera app?", home: "Privacy & safety · What commands can reach",
    help: "Allow terminals from your paired Tessera apps until you change it again.", aliases: ["server terminal", "terminal access", "shell", "full access terminal", "sandboxed terminal"] },
  { target: { tab: "models", id: "chat-thinking-effort" }, label: "Thinking effort", home: "The chat's model list",
    help: "How much this chat's model thinks before it answers.", aliases: ["effort", "reasoning", "think harder", "thinking level", "think longer"] },
  { target: { tab: "notifications", id: "device-notifications" }, label: "Alerts on this device", home: "Notifications",
    help: "Choose whether this device shows alerts when Tessera isn't in front.", aliases: ["turn off alerts", "turn off notifications", "notifications on my phone", "push", "browser alerts", "mute notifications", "turn on notifications"] },
  { target: { tab: "devices", id: "computer-permissions" }, label: "Computer permissions", home: "Devices",
    help: "Choose a computer to see what agents may do on it.", aliases: ["computer access", "machine permissions", "desktop control", "agent access to my computer"] },
  { target: { tab: "safety", id: "sec-bots" }, label: "Can chats ask your bots for help?", home: "Privacy & safety",
    help: "A bot may have access to more than the chat that asks it for help.", aliases: ["delegate to my bots", "bot handoff", "ask bot for help"] },
  { target: { tab: "safety", id: "sec-ask-outside" }, label: "Ask before writing elsewhere?", home: "Privacy & safety · More protections",
    help: "Ask before changing files outside the chat's folder and other allowed folders.", aliases: ["outside folder", "write permissions", "file approval"] },
  { target: { tab: "secrets", id: "keep-out" }, label: "Keep passwords and keys out of chats", home: "Passwords & keys",
    help: "Takes out what looks like a password or key, from what you type and from what commands print.", aliases: ["redact", "hide passwords", "hide tokens in output", "password in command results", "recognize passwords"] },
  { target: { tab: "safety", id: "sec-e2ee" }, label: "Encrypted connections", home: "Privacy & safety · More protections",
    help: "Every device connects encrypted.", aliases: ["encryption", "e2ee", "encrypted"] },
  { target: { tab: "safety", id: "sec-board-pictures" }, label: "Can agents look at whiteboards?", home: "Privacy & safety · More protections",
    help: "What stands on them, as a picture.", aliases: ["whiteboard pictures", "screenshots"] },
  { target: { tab: "devices", id: "add-device" }, label: "Add a device", home: "Devices",
    help: "Connect a Tessera app, voice for one chat, or a computer for agents.", aliases: ["pair device", "add phone", "pairing code", "voice only", "add machine"] },
  { target: { tab: "devices", id: "agent-access-here" }, label: "Agent access on this computer", home: "Devices · This device",
    help: "On this computer, choose what agents may read, change or run.", aliases: ["work in folders", "local machine", "desktop control", "agent access here"] },
  { target: { tab: "devices", id: "machine-ask" }, label: "When should this computer ask?", home: "Devices · This device",
    help: "Choose whether this computer adds approvals to the chat's rules.", aliases: ["never ask on this computer", "machine approvals", "use chat rules", "ask before risky actions"] },
  { target: { tab: "devices", id: "machine-recovery" }, label: "Put back startup files", home: "Devices · This device",
    help: "Review startup files agents changed here and put back a saved version.", aliases: ["restore file", "undo startup change", "recover startup settings"] },
  { target: { tab: "activity", id: "reported-machine-activity" }, label: "Activity reported to the server", home: "Devices · Activity",
    help: "See recent agent actions across computers or choose one computer.", aliases: ["machine activity", "what agents did", "computer history", "command history"] },
  { target: { tab: "notifications", id: "notification-policy" }, label: "What can alert me?", home: "Notifications",
    help: "Important things, or nothing, on all your devices.", aliases: ["phone alerts", "important only", "inbox only", "too many alerts"] },
  { target: { tab: "notifications", id: "notification-quiet-hours" }, label: "Quiet at night", home: "Notifications",
    help: "Choose from when until when only urgent alerts come through.", aliases: ["quiet hours", "do not disturb", "night", "sleep", "bedtime", "no alerts at night", "silent", "silence", "stop or mute or silence or turn off my phone, alerts and notifications at night"] },
  { target: { tab: "notifications", id: "notification-source-rules" }, label: "Muted", home: "Notifications",
    help: "The chats, bots and schedules that don't alert you.", aliases: ["unmute", "unmute bot", "muted chats", "restore alerts", "undo muted alerts"] },
  { target: { tab: "notifications", id: "notification-digest" }, label: "Daily summary", home: "Notifications",
    help: "Choose when the summary of what alerted nobody comes.", aliases: ["digest", "quiet summary", "hourly summary", "summary time"] },
  { target: { tab: "notifications", id: "notification-delivery-devices" }, label: "Alerts on your other devices", home: "Notifications",
    help: "Choose which of your devices show alerts.", aliases: ["which devices get notifications", "alerts on my other phone", "device delivery"] },
  { target: { tab: "notifications", id: "notification-reminders" }, label: "Upcoming reminders", home: "Notifications",
    help: "See or cancel reminders that are still to come.", aliases: ["cancel reminder", "scheduled alerts", "future reminders"] },
  { target: { tab: "notifications", id: "notification-test" }, label: "Send a test", home: "Notifications",
    help: "See whether alerts reach this device, or all of them.", aliases: ["send a test alert", "check alert delivery", "test notifications", "test phone alert"] },
  { target: { tab: "models", id: "model-accounts" }, label: "Accounts and services", home: "Models",
    help: "Connect a subscription, API key or local model server, or find a listed model’s price details.", aliases: ["connect an AI", "set up Tessera", "resume setup", "first run", "setup wizard", "provider token", "token", "api key", "model password", "credential", "connect ChatGPT", "Ollama", "model price", "local model offline"] },
  { target: { tab: "models", id: "new-chat-model" }, label: "Model for new chats", home: "Models",
    help: "Choose a starting model without changing other open chats.", aliases: ["default model", "starting model", "use this model for new conversations"] },
  { target: { tab: "models", id: "remembered-thinking" }, label: "Starting thinking levels", home: "Models",
    help: "See how much each model will think when a regular chat remembers a level for it.", aliases: ["remembered effort", "default reasoning", "thinking default", "starting effort", "think longer"] },
  { target: { tab: "models", id: "background-titles-model" }, label: "Titles and summaries", home: "Models · Background models",
    help: "Choose which model processes chat titles, summaries and page extracts.", aliases: ["utility model", "title model", "summaries model", "page extracts"] },
  { target: { tab: "models", id: "background-memory-model" }, label: "Review chats for memory", home: "Models · Background models",
    help: "Choose the model that reviews what to remember from chats.", aliases: ["memory model", "model that remembers", "review chat memory"] },
  { target: { tab: "models", id: "helpers-by-default" }, label: "Helpers by default", home: "Models",
    help: "Set the helper allowance for chats without their own limits.", aliases: ["default helpers", "helper limit", "how many helpers", "subagents"] },
  { target: { tab: "usage", id: "usage-estimates" }, label: "Estimated usage costs", home: "Usage",
    help: "See usage and estimated costs for the period you choose.", aliases: ["spend", "tokens", "price", "cost estimate", "subscription fee", "plan limits", "when does allowance reset",
      "usage history", "usage chart", "stock chart", "graph over time", "zoom", "usage by day", "usage by week", "usage by month", "usage by year"] },
  { target: { tab: "memory", id: "shared-profile" }, label: "Shared profile", home: "Memory & skills",
    help: "What assistants remember about you.", aliases: ["forget something about me", "delete memory", "delete what it remembers", "erase, remove or delete what Tessera knows about me", "personal profile", "edit profile", "move memory entry"] },
  { target: { tab: "memory", id: "shared-work-memory" }, label: "Shared work memory", home: "Memory & skills",
    help: "What assistants remember about your work.", aliases: ["work notes", "remember my projects", "forget work memory", "delete work memory", "edit work memory"] },
  { target: { tab: "skills", id: "set-skills" }, label: "Saved skills", home: "Memory & skills",
    help: "Steps assistants saved to use again.", aliases: ["remove a skill", "learned procedure", "saved steps", "delete skill"] },
  { target: { tab: "connection", id: "home-network" }, label: "Allow other devices on the network", home: "Connection · Home network",
    help: "Let other devices reach the server over a network it is connected to.", aliases: ["LAN", "at home", "Wi-Fi", "listen address"] },
  { target: { tab: "connection", id: "away-access" }, label: "Connect from away", home: "Connection · Away from home",
    help: "See whether an address is shared and set up or remove a way to connect from away.", aliases: ["remote access", "Cloudflare", "Tailscale", "tunnel", "headers", "share address"] },
  { target: { tab: "connection", id: "browser-access" }, label: "Open Tessera in a web browser", home: "Connection · Web browsers",
    help: "Let paired browsers sign in at your server’s web address.", aliases: ["browser login", "web access", "work computer", "web app"] },
  { target: { tab: "updates", id: "app-versions" }, label: "Update Tessera", home: "Updates",
    help: "Which version runs, and what a new one brings.", aliases: ["update app", "update server", "check for updates", "up to date", "new version", "app version", "server version", "upgrade", "latest release", "what is new", "changelog", "github", "installer"] },
  { target: { tab: "updates", id: "update-check" }, label: "Look for new versions", home: "Updates",
    help: "Once a day, from GitHub.", aliases: ["stop checking for updates", "turn off update check"] },
  { target: { tab: "updates", id: "update-auto" }, label: "Install new versions at night", home: "Updates",
    help: "While nothing is running.", aliases: ["automatic updates", "auto update", "update by itself", "update at night"] },
  { target: { tab: "help", id: "help-how-do-i" }, label: "How do I …?", home: "Help & tour", // its questions (docs/help/how-do-i.md)
    help: "Short answers to the first questions.", aliases: ["find an old chat", "delete a chat", "stop it", "see which chat needs me", "answer when it asks something", "choose how much it asks me", "keep it quiet at night",
      "make it remember or forget something", "write a note", "repeat something every day", "use it on my phone", "show it a picture", "talk to it", "change which AI answers", "know what it costs", "update Tessera"] },
  { target: { tab: "help", id: "keyboard-shortcuts" }, label: "Keyboard shortcuts", home: "Help & tour",
    help: "All of them on one page.", aliases: ["hotkeys", "keys", "shortcut list"] },
  { target: { tab: "help", id: "help-legal" }, label: "Legal", home: "Help & tour",
    help: "Open the terms, privacy notice and open-source licences.", aliases: ["privacy notice", "terms of use", "licences", "licenses", "Apache"] },
  { target: { tab: "web", id: "web-search-first" }, label: "Which search service should Tessera try first?", home: "Web & voice",
    help: "Automatic, DuckDuckGo or your own SearXNG.", aliases: ["search engine", "search fallback", "private search", "SearXNG", "DuckDuckGo"] },
  { target: { tab: "web", id: "web-search-keys" }, label: "Search service keys", home: "Web & voice",
    help: "Save or remove keys for other services that may receive searches.", aliases: ["Brave Search", "Tavily", "second search service"] },
  { target: { tab: "web", id: "server-web-browser" }, label: "Run web views on this server?", home: "Web & voice",
    help: "Turn the shared browser on or off, or see why it cannot run.", aliases: ["browser off", "enable browser", "Chromium", "low memory"] },
  { target: { tab: "web", id: "browser-private-sites" }, label: "Skip prompts for these private sites in all chats", home: "Web & voice",
    help: "Choose which exact private addresses agents can open without asking about the address.", aliases: ["allowed private sites", "localhost", "local site", "private address prompt"] },
  { target: { tab: "web", id: "browser-picture" }, label: "Picture while pages move", home: "Web & voice · More about web views",
    help: "Choose how the server balances sharp pictures against speed.", aliases: ["web view quality", "smooth", "sharp"] },
  { target: { tab: "web", id: "browser-window" }, label: "Show the browser window on the server?", home: "Web & voice · More about web views",
    help: "Choose whether web views are visible on the server's screen.", aliases: ["headless", "browser window", "visible browser"] },
  { target: { tab: "web", id: "voice-recognition" }, label: "Dictation", home: "Web & voice",
    help: "Whether it works, and where your speech is turned into words.", aliases: ["voice typing", "dictate", "microphone", "speech to text", "who receives audio"] },
  { target: { tab: "web", id: "voice-reply" }, label: "Talking back", home: "Web & voice",
    help: "Whether replies can be read aloud, and by which voice.", aliases: ["voice preview", "read aloud", "speech output", "text to speech"] },
  { target: { tab: "web", id: "voice-route" }, label: "Where speech is handled", home: "Web & voice · More voice settings",
    help: "Choose offline speech, server speech or a speech service.", aliases: ["voice engine", "OpenRouter voice", "OpenAI speech", "local speech", "disable voice"] },
  { target: { tab: "web", id: "voice-language" }, label: "Speech language", home: "Web & voice · More voice settings",
    help: "Choose a speech language or use this device's language.", aliases: ["dictation language", "voice language"] },
  { target: { tab: "web", id: "voice-recordings" }, label: "Save audio on this server?", home: "Web & voice",
    help: "Keep or delete recordings saved on the server.", aliases: ["keep recordings", "delete recordings", "voice retention"] },
  { target: { tab: "web", id: "set-voice-preparation" }, label: "Get voice ready in the background", home: "Web & voice · More voice settings",
    help: "Download speech files for this server without opening the microphone.", aliases: ["voice download", "Whisper", "Piper", "Vosk"] },
  { target: { tab: "web", id: "voice-review" }, label: "Review tapped dictation before sending?", home: "Web & voice · More voice settings",
    help: "Choose whether a tap on the microphone sends automatically on this device.", aliases: ["auto send dictation", "review transcript"] },
  { target: { tab: "web", id: "set-phone-assistant" }, label: "Phone assistant", home: "Web & voice · More voice settings",
    help: "Use the Android assistant shortcut to start a Tessera voice chat.", aliases: ["Android assistant", "digital assistant", "Samsung side button", "assistant chat"] },
];

/** What people look for that Tessera doesn't have: said in one line, with the rows that come closest. One of `within`
 *  says it too in a longer question that finds nothing. */
const absent: readonly { names: readonly string[]; within?: string; text: string; near?: readonly string[] }[] = [
  { names: ["sound", "sounds", "ringtone", "vibrate", "vibration", "volume", "beep", "noise"], within: "sound", text: "Sounds are set in your phone's or computer's own settings." },
  { names: ["font", "typeface"], within: "font", text: "The font can't be changed, the size of the text can.", near: ["look-text-size"] },
  { names: ["language", "app language", "translate", "translation"], within: "language", text: "Tessera's own words are in English only.", near: ["voice-language"] },
  { names: ["change shortcuts", "own shortcuts", "custom shortcuts", "edit shortcuts", "remap keys"], text: "Keyboard shortcuts can't be changed." },
  { names: ["backup", "back up"], within: "backup", text: "Tessera makes no backups of its own. What it keeps is in files on your server." },
  { names: ["delete everything", "delete all", "erase everything", "reset", "factory reset", "wipe", "start over"], text: "Nothing deletes everything at once.",
    near: ["shared-profile", "saved-password-access", "set-skills", "voice-recordings"] },
];

const filler = new Set(["a", "an", "and", "are", "can", "do", "does", "for", "how", "i", "in", "is", "it", "make", "me", "my", "of", "on", "or", "the", "to", "what", "where", "with", "you", "your"]);
function words(text: string) {
  const all: string[] = text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  const main = all.filter((w) => !filler.has(w));
  return main.length ? main : all;
}
const indexed = entries.map((row) => {
  const names = [row.label, ...row.aliases].map(words);
  return { row, names, keys: new Set([...names.flat(), ...words(row.help)]) };
});

export function findRows(query: string) {
  const wanted = words(query);
  if (!wanted.length) return [];
  const hits = indexed.flatMap(({ row, names, keys }) => {
    let score = 0;
    for (const w of wanted) {
      if (keys.has(w)) score += 3;
      else if ([...keys].some((k) => k.startsWith(w))) score += 1;
      else return [];
    }
    const named = names.some((n) => wanted.every((w) => n.some((k) => k.startsWith(w))));
    if (names.some((n) => n.join(" ") === wanted.join(" "))) score += 20;
    else if (named) score += 6;
    return [{ row, score, named }];
  });
  // A row that only mentions the words counts where nothing is called that.
  const named = hits.filter((hit) => hit.named);
  return (named.length ? named : hits).sort((a, b) => b.score - a.score).map(({ row }) => row);
}

/** The honest line for something that doesn't exist here. It goes by itself once a row has that very name. */
export function missingFor(query: string, found: readonly SettingEntry[]) {
  const asked = words(query), wanted = asked.join(" ");
  if (wanted.length < 4) return undefined;
  const hit = absent.find(({ names, within }) => names.some((name) => words(name).join(" ").startsWith(wanted)) || (!found.length && !!within && asked.includes(within)));
  if (!hit || entries.some((row) => [row.label, ...row.aliases].some((name) => hit.names.includes(name.toLowerCase())))) return undefined;
  return { text: hit.text, near: (hit.near ?? []).flatMap((id) => entries.find((row) => row.target.id === id) ?? []) };
}

/** What one does to a setting: it stands in no section's words. */
const doing = new Set(["add", "change", "choose", "delete", "disable", "edit", "enable", "find", "new", "off", "open", "remove", "see", "set", "show", "start", "stop", "switch", "turn"]);

// Offer a section only when every word is close to something in it.
function near(a: string, b: string): number {
  if (a === b) return 6;
  if (a.length < 3 || b.length < 3) return 0;
  if ((a.startsWith(b) || b.startsWith(a)) && Math.abs(a.length - b.length) < 3) return 3;
  if (Math.abs(a.length - b.length) > 1) return 0;
  const [short, long] = a.length > b.length ? [b, a] : [a, b];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  const rest = long.slice(i + 1);
  if (short.slice(i + Number(a.length === b.length)) === rest) return 2;
  return a.length === b.length && short[i] === long[i + 1] && short[i + 1] === long[i] && short.slice(i + 2) === long.slice(i + 2) ? 2 : 0;
}
export function closestSection<T extends { label: string; hint: string; keys?: string }>(query: string, sections: readonly T[]): T | undefined {
  const wanted = words(query).filter((w) => !doing.has(w));
  let closest: T | undefined;
  let best = 0;
  for (const section of sections) {
    const keys = words(`${section.label} ${section.hint} ${section.keys ?? ""}`);
    const close = wanted.map((w) => Math.max(...keys.map((k) => near(w, k)))), score = close.reduce((sum, n) => sum + n, 0);
    if (close.every(Boolean) && score > best) {
      best = score;
      closest = section;
    }
  }
  return closest;
}
