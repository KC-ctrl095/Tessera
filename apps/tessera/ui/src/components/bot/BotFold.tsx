import { createEffect, createSignal, createUniqueId, Show, type JSX } from "solid-js";
import { Icon } from "../icons";

/** A part of the bot on one line: its name, how it stands, and it opens in place (the same line as a task's "More"). */
export function FoldLine(props: { title: string; answer?: JSX.Element; open: boolean; onToggle: () => void; id?: string; controls?: string }) {
  return (
    <button type="button" class="form-more-line bot-fold-toggle" id={props.id} aria-expanded={props.open} aria-controls={props.controls} onClick={props.onToggle}>
      <Icon class="disc-chev" name="chevronRight" size={14} />
      <span class="bot-fold-text">
        <span class="setting-title">{props.title}</span>
        <Show when={props.answer}><span class="setting-help">{props.answer}</span></Show>
      </span>
    </button>
  );
}

/** One step from the summary to its controls, including direct links into the editor. */
export function BotFold(props: {
  section: string;
  title: string;
  answer?: JSX.Element;
  reveal?: boolean;
  class?: string;
  id?: string;
  children: JSX.Element;
}) {
  const [open, setOpen] = createSignal(!!props.reveal);
  const [visited, setVisited] = createSignal(!!props.reveal);
  const content = createUniqueId();
  createEffect(() => {
    if (props.reveal) { setOpen(true); setVisited(true); }
  });
  return (
    <section class={`be-sec bot-fold ${props.class ?? ""}`} data-bot-section={props.section}>
      <FoldLine title={props.title} answer={props.answer} id={props.id} controls={content} open={open()} onToggle={() => { setVisited(true); setOpen(!open()); }} />
      <div id={content} hidden={!open()} class="bot-fold-body">
        <Show when={visited()}>{props.children}</Show>
      </div>
    </section>
  );
}
