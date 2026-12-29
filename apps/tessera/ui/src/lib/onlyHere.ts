// What this device alone has, because the server has not got it yet: messages, and words in notes. For the screen
// without a connection, the press on "Offline", and a device that was signed out.
import { typedText } from "./images";
import { notesFor } from "./noteDrafts";
import { waitingFor } from "./outbox";
import { state } from "./store";
import { plural } from "./util";
import { workspaceServer } from "./workspace";

/** Where it belongs, and the words. `hidden`: a private chat's. */
export interface Words { kind: "message" | "note"; id?: string; where: string; text: string; hidden?: boolean }

/** The oldest first. */
export async function onlyHere(server = workspaceServer() ?? ""): Promise<Words[]> {
  const messages = (await waitingFor(server)).map(({ info, message }): Words => ({
    kind: "message",
    id: info.id.startsWith("new:") ? undefined : info.id,
    where: state.sessions[info.id]?.info.title || info.title || "New chat",
    text: typedText(message.content) || plural(message.content.length + message.files.length, "file", "files"),
    hidden: !!info.private,
  }));
  const notes = (await notesFor(server)).map((d): Words => ({ kind: "note", id: d.base.id, where: d.title, text: d.content }));
  return [...messages, ...notes];
}

/** "3 messages and a note" */
export const counted = (list: Words[]) => {
  const n = (kind: Words["kind"], one: string) => {
    const c = list.filter((w) => w.kind === kind).length;
    return c > 1 ? `${c} ${kind}s` : c ? one : "";
  };
  return [n("message", "A message"), n("note", list.some((w) => w.kind === "message") ? "a note" : "A note")].filter(Boolean).join(" and ");
};
