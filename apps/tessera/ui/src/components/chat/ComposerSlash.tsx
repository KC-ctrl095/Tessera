// "/" in the message box: the commands there are, in a list over it. What one does is ./ComposerCommands.ts (the two that
// send are the box's own). Comes with the box's other keys (./ComposerKeys.ts).
import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import { fastAvailable } from "../../lib/actions";
import { PRIVATE_CHAT_SUMMARY } from "../NewMenu";
import type { Box } from "./ComposerKeys";

interface SlashCommand {
  name: string;
  args?: string;
  desc: string;
}

const COMMANDS: SlashCommand[] = [
  { name: "new", desc: "New chat" },
  { name: "private", desc: PRIVATE_CHAT_SUMMARY },
  { name: "clear", desc: "Start a new chat in this tile" },
  { name: "steer", args: "<message>", desc: "Send while the agent works" },
  { name: "queue", args: "<message>", desc: "Send after this turn" },
  { name: "goal", args: "[goal | clear]", desc: "Set the goal of this chat; alone it shows it, “clear” removes it" },
  { name: "compact", args: "[instructions]", desc: "Summarize older messages to make room" },
  { name: "model", args: "[provider/model]", desc: "Change the model for this chat only" },
  { name: "thinking", args: "[level]", desc: "How hard the model thinks (options depend on the model)" },
  { name: "permission", args: "[default|ask|yolo|read_only]", desc: "Change permissions for this chat only" },
  { name: "yolo", desc: "Turn YOLO on or off for this chat" },
  { name: "fast", args: "[on|off]", desc: "Fast mode may cost extra. Leave out on or off to review the switch." },
  { name: "show", args: "[address]", desc: "Show a web page beside this chat (alone: an empty one to type in)" },
  { name: "split", desc: "Open a new tile beside this one" },
  { name: "bot", args: "<handle>", desc: "Chat with a bot in a new tile" },
  { name: "cwd", args: "[path]", desc: "Change the starting folder on the server, not what the agent can access" },
  { name: "branch", desc: "Branch this chat into a new tile" },
  { name: "rewind", desc: "Review what can be undone since your last message" },
  { name: "rename", args: "[title]", desc: "Rename this chat" },
];

export function slashCommands(box: Box) {
  const [now, setNow] = createSignal(0);
  const [dismissed, setDismissed] = createSignal(false);
  const matches = (): SlashCommand[] => {
    const m = /^\/(\S*)$/.exec(box.text());
    if (!m || dismissed()) return [];
    const q = m[1].toLowerCase();
    // /fast only where the model offers it (typing it elsewhere still explains).
    return COMMANDS.filter((c) => c.name.startsWith(q) && (c.name !== "fast" || fastAvailable(box.paneId)));
  };
  const complete = (c: SlashCommand) => {
    box.write(`/${c.name}${c.args ? " " : ""}`);
    box.el().focus();
  };

  /** Whether it was a key for the list. */
  const key = (e: KeyboardEvent): boolean => {
    const all = matches(), c = all[now()];
    if (!c) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") return setNow((now() + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length), true;
    if (e.key === "Tab") return complete(c), true;
    if (e.key === "Escape") return setDismissed(true), true;
    if (e.key !== "Enter" || e.shiftKey || e.altKey) return false;
    // Written out it goes off: here if it can have more behind it, else as any message does.
    const whole = box.text().slice(1).toLowerCase() === c.name;
    if (whole && !c.args) return false;
    if (whole) box.submit();
    else complete(c);
    return true;
  };

  /** The words in the box are what was said before, not the start of a command. */
  const quiet = () => { setDismissed(true); };

  const List = () => {
    const all = createMemo(matches);
    createEffect(on(box.text, () => setDismissed(false), { defer: true }));
    createEffect(on(all, () => setNow(0)));
    return (
      <Show when={all().length}>
        <div class="slash-pop" role="listbox" aria-label="Commands">
          <For each={all()}>{(c, i) => (
            <button type="button" role="option" class="slash-item" classList={{ active: i() === now() }} aria-selected={i() === now()}
              onMouseEnter={() => setNow(i())} onMouseDown={(e) => e.preventDefault()} onClick={() => complete(c)}>
              <span class="slash-name">/{c.name}</span>
              <Show when={c.args}><span class="slash-args">{c.args}</span></Show>
              <span class="slash-desc">{c.desc}</span>
            </button>
          )}</For>
        </div>
      </Show>
    );
  };
  return { key, quiet, List };
}
