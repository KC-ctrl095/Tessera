// The building blocks every Settings section uses: a card, a row with a title
// and a line of help, a row with a switch, a fold-out "Advanced" block, and the
// placeholders shown while a section loads or the server isn't there. One copy,
// so every section looks and behaves the same.
import { For, Show, children, createContext, createEffect, createMemo, createSignal, createUniqueId, onCleanup, useContext, type JSX } from "solid-js";
import { errorMessage, settingsTarget } from "../../lib/ui";
import "../../styles/ux-ia.css";
import { Icon, Spinner, type IconName } from "../icons";
import { Toggle } from "../primitives";

export function Card(props: { children: JSX.Element; class?: string }) {
  return <div class={"card" + (props.class ? " " + props.class : "")}>{props.children}</div>;
}

interface RowCopy {
  id?: string;
  title: string;
  answer?: string;
  help?: JSX.Element;
  details?: JSX.Element;
}

/** After the words of what unfolds here: ⌄, and ⌃ while it is open. An arrow to the right only leads to another page. */
export const Unfold = () => <Icon name="chevronDown" size={14} class="unfold" />;

/** The decision, one grey line under it, its control at the right (`col`: under it). What needs more words
 *  has them behind Details, at the end of that line. */
export function Row(props: RowCopy & { children?: JSX.Element; col?: boolean }) {
  const titleId = createUniqueId();
  const helpId = createUniqueId();
  const detailsId = createUniqueId();
  const [open, setOpen] = createSignal(false);
  return (
    <div class="setting-row" classList={{ col: !!props.col }} id={props.id}
      tabIndex={props.id ? -1 : undefined} role={props.id ? "group" : undefined}
      aria-labelledby={props.id ? titleId : undefined} aria-describedby={props.id && props.help ? helpId : undefined}>
      <div class="setting-text">
        <div class="setting-title" id={titleId}>{props.title}</div>
        <Show when={props.answer}><div class="setting-answer">{props.answer}</div></Show>
        <Show when={props.help || props.details}>
          <div class="setting-help">
            <span id={helpId}>{props.help}</span>
            <Show when={props.details}>
              {/* (A space, so nothing is left of it where Details starts a line.) */}
              <span class="setting-gap">{" "}</span>
              <button type="button" class="setting-disclose" aria-label={`Details: ${props.title}`} aria-expanded={open()}
                aria-controls={detailsId} onClick={() => setOpen(!open())}>Details<Unfold /></button>
            </Show>
          </div>
        </Show>
      </div>
      <Show when={props.details}><div id={detailsId} hidden={!open()} class="setting-help setting-details-body"><Show when={open()}>{props.details}</Show></div></Show>
      {props.children}
    </div>
  );
}

/** Over the card it belongs to, never inside it; what adds to the card stands at its end. */
export function Scope(props: { label: string; id?: string; children?: JSX.Element }) {
  return (
    <Show when={props.children} fallback={<h4 class="setting-scope" id={props.id} tabIndex={props.id ? -1 : undefined}>{props.label}</h4>}>
      <div class="setting-head" id={props.id} tabIndex={props.id ? -1 : undefined}><h4 class="setting-scope">{props.label}</h4>{props.children}</div>
    </Show>
  );
}

/** What a question calls a folder: its full path, and the home folder by its name, never "~" alone. */
export const folderWords = (path: string, home?: string | null) => (path === home ? "your whole home folder" : path);

/** A vertical list of two to four choices, with native radio navigation. */
export function ChoiceList<T extends string>(props: {
  label: string; value: T; options: readonly { value: T; label: string; help?: string }[];
  busy?: boolean; onChange: (value: T) => void;
}) {
  const name = createUniqueId();
  let list!: HTMLFieldSetElement;
  return (
    <fieldset ref={list} class="setting-choices" aria-label={props.label} aria-busy={props.busy}>
      <For each={props.options}>{(o) => (
        <label class="setting-choice">
          <input type="radio" name={name} value={o.value} checked={props.value === o.value} aria-disabled={props.busy}
            onChange={(e) => {
              // The confirmed/saved choice stays checked even if the user cancels or the save fails.
              e.currentTarget.checked = false;
              for (const radio of list.querySelectorAll<HTMLInputElement>("input")) radio.checked = radio.value === props.value;
              if (!props.busy) props.onChange(o.value);
            }} />
          <span><span class="setting-choice-label">{o.label}</span><Show when={o.help}><span class="setting-help">{o.help}</span></Show></span>
        </label>
      )}</For>
    </fieldset>
  );
}
/** Keep the switch mounted while saving so keyboard focus stays on the control. */
export function SwitchRow(props: RowCopy & {
  checked: boolean;
  disabled?: boolean;
  saving?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Row id={props.id} title={props.title} answer={props.answer} help={props.help} details={props.details}>
      <span class="setting-switch">
        <Toggle checked={props.checked} disabled={props.disabled && !props.saving} busy={props.saving} onChange={props.onChange} label={props.title} />
        <Show when={props.saving}><Spinner size={16} /></Show>
      </span>
    </Row>
  );
}

/** Settings few people need, folded away until asked for. */
export function Advanced(props: { children: JSX.Element; label?: string; open?: boolean; openFor?: readonly string[] }) {
  const [open, setOpen] = createSignal(!!props.open);
  createEffect(() => {
    if (props.openFor?.includes(settingsTarget()?.id ?? "")) setOpen(true);
  });
  return (
    <div class="advanced-block">
      <button type="button" class="disclosure" aria-expanded={open()} onClick={() => setOpen(!open())}>
        {props.label ?? "Advanced"}
        <Unfold />
      </button>
      <Show when={open()}>
        <div class="advanced">{props.children}</div>
      </Show>
    </div>
  );
}

/** A line that leads to a page of its own (Passwords & keys, Activity…): its name, where it stands, an arrow. */
export function PageRow(props: { icon?: IconName; title: string; help?: JSX.Element; warn?: boolean; onOpen: () => void; id?: string }) {
  return (
    <button type="button" class="page-row" id={props.id} onClick={props.onOpen}>
      <Show when={props.icon}>
        {(icon) => (
          <span class="page-row-icon">
            <Icon name={icon()} size={16} />
          </span>
        )}
      </Show>
      <span class="page-row-text">
        <span class="setting-title">{props.title}</span>
        <Show when={props.help}>
          <span class="setting-help" classList={{ "warn-text": props.warn }}>{props.help}</span>
        </Show>
      </span>
      <Icon name="chevronRight" size={15} class="page-row-chev" />
    </button>
  );
}

/** A spinner while something loads; what went wrong if it couldn't. */
export function LoadingBlock(props: { error?: unknown }) {
  return (
    <div class="empty-state">
      <Show when={props.error} fallback={<Spinner size={20} />}>
        <span class="empty-icon">
          <Icon name="alertCircle" size={20} />
        </span>
        <p>{errorMessage(props.error)}</p>
      </Show>
    </div>
  );
}

const Parts = createContext<(coming: () => boolean) => void>();
let opened: (() => boolean)[] = [];
/** Whether the page opened last still waits for one of its answers. */
export const pageStillComing = () => opened.some((coming) => coming());
/** Called by a part of a page that has to ask the server first: `coming` while it has no answer. */
export const pageWaitsFor = (coming: () => boolean) => useContext(Parts)?.(coming);

/** A page comes whole: what is there waits for what is on its way, a second at most, so nothing is pushed away by
 *  what comes after it. (Not Suspense: that takes the page away again on a poll or a newly opened disclosure, and
 *  with it the focus and the place.) */
export function PageContent(props: { children: JSX.Element }) {
  const parts: (() => boolean)[] = (opened = []);
  const [late, setLate] = createSignal(false);
  const timer = setTimeout(() => setLate(true), 1000);
  onCleanup(() => clearTimeout(timer));
  const Whole = () => {
    const content = children(() => props.children);
    const there = createMemo<boolean>((was) => was || (!!content() && (late() || !parts.some((coming) => coming()))), false);
    return <>{there() ? content() : <LoadingBlock />}</>;
  };
  return <Parts.Provider value={(coming) => parts.push(coming)}><Whole /></Parts.Provider>;
}

export function NotConnected() {
  return (
    <div class="empty-state">
      <span class="empty-icon">
        <Icon name="wifiOff" size={20} />
      </span>
      <p>Connect to your server to change these settings.</p>
    </div>
  );
}
