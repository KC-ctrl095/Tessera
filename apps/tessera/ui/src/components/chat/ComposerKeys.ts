// What the message box does with a few keys besides writing. Escape in the empty box of a chat that works, and once more:
// it stops. The arrow up in the empty box brings back what one wrote last in this chat, then what was before it, and the
// arrow down goes the other way. "@" is ./ComposerAt.tsx, "/" ./ComposerSlash.tsx. Comes once the app has settled, at the
// latest with the first focus of a box.
import { createSignal } from "solid-js";
import { unwrap } from "solid-js/store";
import type { ContentPart } from "../../proto/ContentPart";
import { typedText } from "../../lib/images";
import { namesOf, type Names } from "../../lib/named";
import type { SessionState } from "../../lib/store";
import { atNames, keep, namedIn } from "./ComposerAt";
import { slashCommands } from "./ComposerSlash";

export { namedIn };
export interface Box {
  paneId: string;
  /** A private chat: nothing of what is kept here can be opened there. */
  priv: () => boolean;
  el: () => HTMLTextAreaElement;
  text: () => string;
  /** These words are in the box, the cursor behind them. */
  write: (text: string) => void;
  session: () => SessionState | undefined;
  busy: () => boolean;
  stop: () => void;
  /** Whether a sent message was being changed here: it no longer is, and what was in the box is there again. */
  unedit: () => boolean;
  submit: () => void;
}
export type BoxKeys = ReturnType<typeof boxKeys>;

export function boxKeys(box: Box) {
  /** Escape was pressed: the next one stops. Not for long. */
  const [armed, setArmed] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (on: boolean) => {
    clearTimeout(timer);
    setArmed(on);
    if (on) timer = setTimeout(() => setArmed(false), 3000);
  };

  /** The message of mine that is in the box, as it was put there: once it is changed it is a new one. */
  let at: { chat: string; key: string | number; text: string } | undefined;
  /** What I wrote in this chat, the last one first; the same twice in a row counts once. */
  const mine = () => {
    const s = box.session()!, out: { key: string | number; text: string; names: Names }[] = [];
    const add = (key: string | number, content: ContentPart[]) => {
      const text = typedText(content).trim();
      if (text && text !== out[out.length - 1]?.text) out.push({ key, text, names: namesOf(content) });
    };
    for (const p of [...s.pending].reverse()) add(p.id, p.content);
    for (const e of [...unwrap(s.entries)].reverse()) if (e.kind === "user" && !e.author) add(e.seq, e.content);
    return out;
  };
  const go = (dir: 1 | -1): boolean => {
    const el = box.el(), text = box.text(), s = box.session();
    if (!s) return false;
    if (at && (at.chat !== s.info.id || at.text !== text)) at = undefined;
    // With words of one's own in the box, or the cursor moved, the arrows are for the text.
    if (text ? !at || el.selectionStart !== text.length || el.selectionEnd !== text.length : dir < 0) return false;
    const all = mine(), now = at ? all.findIndex((m) => m.key === at!.key) : -1, next = all[now + dir];
    if (next) {
      at = { chat: s.info.id, key: next.key, text: next.text };
      keep(next.names);
      box.write(next.text);
    } else if (dir < 0) {
      at = undefined;
      box.write("");
    } else if (s.hasOlderHistory) {
      const last = all[all.length - 1]?.key;
      void import("../../lib/history").then((m) => m.historyUntilUser(s.info.id, typeof last === "number" ? last : undefined)).then(() => {
        if (box.session()?.info.id === s.info.id && box.text() === text && mine().length > all.length) go(1);
      }).catch(() => { /* it stays at the oldest that is here */ });
    }
    return true;
  };

  const at_ = atNames(box), slash = slashCommands(box);
  /** Whether it was one of these keys. */
  const key = (e: KeyboardEvent): boolean => {
    if (slash.key(e) || at_.key(e)) return true;
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    if (e.key === "Escape" && box.unedit()) return true;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") return go(e.key === "ArrowUp" ? 1 : -1);
    if (e.key !== "Escape" || box.text() || !box.busy()) return false;
    // (Held down it is one press.)
    if (e.repeat) return true;
    if (armed()) box.stop();
    arm(!armed());
    return true;
  };
  /** What was said before stands in the box: it begins neither a command nor a name. */
  const quiet = () => { slash.quiet(); at_.quiet(); };
  return { armed, key, quiet, Marks: at_.Marks, List: () => [at_.List(), slash.List()] };
}
