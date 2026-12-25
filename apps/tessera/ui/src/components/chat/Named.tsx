// The names in my message that stand for something (picked with "@", lib/named.ts) stand out in it, and a note or a chat
// opens from there, beside this one. Comes with the first message that has one.
import { For, Show } from "solid-js";
import "../../styles/at.css";
import type { ContentPart } from "../../proto/ContentPart";
import { namesOf, piecesOf, type Piece } from "../../lib/named";
import { openNote } from "../../lib/notes";
import { openSession } from "../../lib/workspace";

export function Named(props: { text: string; content: readonly ContentPart[] }) {
  const open = (p: Piece) => {
    const [kind, id] = p.to!.split(" ");
    if (kind === "note") openNote(id);
    else openSession(id, { newPane: true });
  };
  return (
    <For each={piecesOf(props.text, namesOf(props.content))}>{(p) => (
      <Show when={p.to} fallback={p.text}>
        <Show when={/^(note|chat) /.test(p.to!)} fallback={<span class="at-name" title={p.to!.startsWith("file ") ? p.to!.slice(5) : undefined}>{p.text}</span>}>
          {/* (No button: a long name goes on in the next line as the words do.) */}
          <span class="at-name at-link" role="link" tabindex="0" onClick={() => open(p)} onKeyDown={(e) => { if (e.key === "Enter") open(p); }}>{p.text}</span>
        </Show>
      </Show>
    )}</For>
  );
}
