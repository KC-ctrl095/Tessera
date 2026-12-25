// What the long forms share (a scheduled task, a bot): a field with its name and what is missing in it, a choice that
// opens the app's own menu, a line that holds the rest, and the chat's model menu as a field. One height, one left edge.
import { Show, createSignal, createUniqueId, type JSX } from "solid-js";
import "../styles/form.css";
import type { ModelRef } from "../proto/ModelRef";
import type { ThinkingLevel } from "../proto/ThinkingLevel";
import type { ThinkingOption } from "../proto/ThinkingOption";
import { scrollBehavior } from "../lib/motion";
import { ModelMenu } from "./chat/Pickers";
import { Icon, type IconName } from "./icons";
import { Popover, openMenu, type MenuItem } from "./primitives";

export function Field(props: { label: string; id?: string; name?: string; class?: string; side?: JSX.Element; wrong?: string | null | false; children: JSX.Element }) {
  const label = createUniqueId();
  return (
    <div class={"field" + (props.class ? " " + props.class : "")} classList={{ wrong: !!props.wrong }} data-field={props.name} id={props.id}
      tabIndex={props.id ? -1 : undefined} role="group" aria-labelledby={label}>
      <div class="field-head">
        <span class="field-label" id={label}>{props.label}</span>
        {props.side}
      </div>
      {props.children}
      <Show when={props.wrong}><span class="field-wrong" role="alert">{props.wrong}</span></Show>
    </div>
  );
}

/** Brings the first field with something missing into view, ready to type in. */
export function showField(form: HTMLElement, name: string) {
  // (What it says comes first, so that it is in view too.)
  requestAnimationFrame(() => {
    const field = form.querySelector<HTMLElement>(`[data-field="${name}"]`);
    field?.scrollIntoView({ block: "center", behavior: scrollBehavior() });
    field?.querySelector<HTMLElement>("input, textarea, button.pick")?.focus({ preventScroll: true });
  });
}

export interface ChooseOption<T extends string> {
  value: T;
  label: string;
  icon?: IconName;
  description?: string;
  warn?: boolean;
}

/** A choice of a few, as a field: it says what is chosen and opens the app's menu. */
export function Choose<T extends string>(props: {
  label: string;
  value: T;
  options: readonly ChooseOption<T>[];
  onChange: (value: T) => void;
  /** Said in place of the chosen option's name. */
  children?: JSX.Element;
  class?: string;
  /** Other rows, or something else than rows, for the menu. */
  open?: (anchor: HTMLElement) => void;
}) {
  const chosen = () => props.options.find((o) => o.value === props.value);
  const rows = (): MenuItem[] => props.options.map((o) => ({
    label: o.label, icon: o.icon, description: o.description, warn: o.warn, checked: o.value === props.value,
    onSelect: () => o.value !== props.value && props.onChange(o.value),
  }));
  return (
    <button type="button" class={"input pick" + (props.class ? " " + props.class : "")} classList={{ warn: !!chosen()?.warn }} data-value={props.value} aria-haspopup="menu"
      aria-label={props.children ? props.label : `${props.label}: ${chosen()?.label ?? ""}`}
      onClick={(e) => (props.open ? props.open(e.currentTarget) : openMenu(e.currentTarget, rows(), "bottom-start"))}>
      <span class="pick-text">{props.children ?? chosen()?.label}</span>
      <Icon name="chevronDown" size={14} class="chip-chev" />
    </button>
  );
}

/** What few need, one press away: a line that says how it stands and opens in place. */
export function More(props: { label?: string; summary?: string; open: boolean; onToggle: (open: boolean) => void; children: JSX.Element }) {
  const id = createUniqueId();
  return (
    <div class="form-more">
      <button type="button" class="form-more-line" aria-expanded={props.open} aria-controls={id} onClick={() => props.onToggle(!props.open)}>
        <Icon name="chevronRight" size={14} class="disc-chev" />
        <span class="form-more-name">{props.label ?? "More"}</span>
        <Show when={!props.open}><span class="form-more-sum">{props.summary}</span></Show>
      </button>
      <div id={id} class="form-more-body" hidden={!props.open}>
        <Show when={props.open}>{props.children}</Show>
      </div>
    </div>
  );
}

/** The chat's own model menu as a field: the model and how much it thinks are one choice. */
export function ChooseModel(props: {
  label: string;
  /** What will answer, in words ("Claude Haiku 5 · Thinking: Low"), and whether the server said so. */
  words: string;
  known: boolean;
  /** Goes with the words, quietly ("Default"). */
  note?: string;
  model: ModelRef | null;
  /** The rows above the list: no model of its own, a role. */
  first: { label: string; chosen: boolean; onSelect: () => void }[];
  thinking?: { level: ThinkingLevel; options: ThinkingOption[]; fallback?: ThinkingLevel };
  onModel: (m: ModelRef) => void;
  onThinking: (level: ThinkingLevel) => void;
}) {
  const [at, setAt] = createSignal<HTMLElement | null>(null);
  return (
    <>
      <button type="button" class="input pick model-pick" aria-haspopup="menu" aria-expanded={!!at()} aria-label={`${props.label}: ${props.words}`} onClick={(e) => setAt(at() ? null : e.currentTarget)}>
        <span class="pick-text"><span classList={{ "job-model-line": props.known }}>{props.words}</span></span>
        <Show when={props.note}><span class="pick-note">{props.note}</span></Show>
        <Icon name="chevronDown" size={14} class="chip-chev" />
      </button>
      <Show when={at()}>
        <Popover anchor={at()!} placement="bottom-start" onClose={() => setAt(null)} class="pop-model" label={props.label}>
          <ModelMenu current={props.model} manage={false} allowOffline scope={props.label} onSelect={props.onModel} onClose={() => setAt(null)}
            effortScope="chat" thinking={props.thinking?.options.length ? { ...props.thinking, onSelect: props.onThinking } : undefined}
            before={
              <div class="model-group">
                {props.first.map((row) => (
                  <button type="button" class="menu-item model-item" classList={{ selected: row.chosen }} role="menuitemradio" aria-checked={row.chosen}
                    onClick={() => { row.onSelect(); setAt(null); }}>
                    <span class="menu-text"><span class="menu-label">{row.label}</span></span>
                    <Show when={row.chosen}><Icon name="check" size={15} class="menu-check" /></Show>
                  </button>
                ))}
              </div>
            } />
        </Popover>
      </Show>
    </>
  );
}
