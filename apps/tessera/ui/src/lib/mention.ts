// A thing put into a chat's message box by its name, from outside of the box: "Ask about this" of a visual or a note.
// As what is picked with "@" there (components/chat/ComposerAt.tsx): the words have its name, the agent reads what it is.
import { brief } from "./named";
import { getDraft, setDraft } from "./workspace";

/** `to`: what the name stands for, as in ./named.ts ("whiteboard wb_…"). */
export async function mention(pane: string, title: string, to: string) {
  const name = brief(title), at = `@${name} `, cur = getDraft(pane);
  (await import("../components/chat/ComposerAt")).keep({ [name]: to });
  if (!cur.includes(at)) setDraft(pane, cur.trim() ? `${cur.replace(/\s+$/, "")} ${at}` : at);
}
