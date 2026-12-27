// A question that is over: one quiet line, in its place in the chat and for a moment under its page.
// Apart from AskPanel so the chat's first download doesn't need the question itself.
import { For, Show, createSignal, type JSX } from "solid-js";
import type { Asked } from "../../lib/asked";
import { plainWords } from "../../lib/stepWords";
import { Icon } from "../icons";
import "../../styles/ask.css";

type Line = Pick<Asked, "label" | "prompt" | "open">;

const Words = (props: { of: Line }) => (
  <>
    <Icon name={props.of.open ? "minus" : "check"} size={14} stroke={2} />
    <b class="ask-done-label">{props.of.label}</b>
    <span class="ask-done-prompt">{plainWords(props.of.prompt)}</span>
  </>
);

export const AnsweredLine = (props: { of: Line }) => (
  <div class="small-line ask-done" role="status"><Words of={props.of} /></div>
);

/** In the chat: it opens to the whole question, all there was to choose, and what was chosen. A login's line
 *  (chat/SecretEntry.tsx) has something else to show there. */
export function AskedLine(props: { of: Asked; children?: JSX.Element; onOpen?: () => void }) {
  const [open, setOpen] = createSignal(false);
  const q = () => props.of;
  return (
    <div class="ask-asked">
      <button type="button" class="small-line ask-done" aria-expanded={open()} onClick={() => (props.onOpen ? props.onOpen() : setOpen(!open()))}>
        <Words of={q()} />
        <Icon name="chevronDown" size={13} class="chev" />
      </button>
      <Show when={open()}>
        <div class="small-more ask-was">
          <p>{q().prompt}</p>
          <Show when={q().options.length}>
            <ul>
              <For each={q().options}>
                {(o) => (
                  <li classList={{ on: o.picked }}>
                    <Show when={o.picked}><Icon name="check" size={14} stroke={2} aria-label="Chosen:" /></Show>
                    <span>{o.label}<Show when={o.about}><small>{o.about}</small></Show></span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={q().own}><p class="ask-own">{q().own}</p></Show>
          {props.children}
        </div>
      </Show>
    </div>
  );
}
