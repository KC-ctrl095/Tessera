// The help pages a person reads in the app (docs/help, served by `get_guide`): their names, and
// what the links and "Settings → …" paths written in them do here.
import type { GuideName } from "../components/Guide";
import type { SettingsTab } from "./ui";

/** The help pages, in the order Help & tour lists them. */
export const HELP_PAGES: { name: GuideName; title: string }[] = [
  { name: "how-do-i", title: "How do I …?" },
  { name: "security", title: "How Tessera keeps you safe" },
  { name: "machines", title: "Letting agents use your computers" },
  { name: "remote-access", title: "Reaching Tessera from anywhere" },
  { name: "notifications", title: "Notifications" },
  { name: "claude-code", title: "Your Claude subscription" },
  { name: "windows", title: "Tessera on Windows" },
];

/** The page a link to a file of the source opens. A file the app doesn't show has none. */
const FILES: Record<string, GuideName> = {
  "how-do-i.md": "how-do-i",
  "safety.md": "security",
  "computers.md": "machines",
  "anywhere.md": "remote-access",
  "notifications.md": "notifications",
  "claude.md": "claude-code",
  "windows.md": "windows",
  "docs/SECURITY.md": "security",
  "docs/MACHINES.md": "machines",
  "docs/REMOTE_ACCESS.md": "remote-access",
  "docs/NOTIFICATIONS.md": "notifications",
  "docs/CLAUDE_CODE.md": "claude-code",
  "docs/WINDOWS.md": "windows",
};

/** Where "Settings → …" leads, by the names Settings gives its sections and pages. */
export const SECTIONS: Record<string, SettingsTab> = {
  Appearance: "appearance",
  Notifications: "notifications",
  Models: "models",
  Usage: "usage",
  "Privacy & safety": "safety",
  "Passwords & keys": "secrets",
  "Memory & skills": "memory",
  "Web & voice": "web",
  Devices: "devices",
  Connection: "connection",
  Updates: "updates",
};

/**
 * A page as the app shows it: links to the other pages open in place (`#page=`), a file the app
 * doesn't show is named in words, and with Settings open a "Settings → …" path goes there (`#go=`).
 */
export function inApp(markdown: string, settingsOpen: boolean): string {
  const out = markdown.replace(/(?<!!)\[([^\]]+)\]\((?![a-z]+:|#)([^)\s]+)\)/gi, (_, text: string, target: string) => {
    const page = FILES[target.replace(/#.*$/, "")];
    if (!page) return text;
    const title = text === target ? HELP_PAGES.find((p) => p.name === page)!.title : text;
    return `[${title}](#page=${page})`;
  });
  if (!settingsOpen) return out;
  return out.replace(/\*\*(Settings → [^*]+)\*\*/g, (bold, path: string) => {
    const tab = path.split(" → ").reverse().map((part) => SECTIONS[part]).find(Boolean);
    return tab ? `**[${path}](#go=${tab})**` : bold;
  });
}
