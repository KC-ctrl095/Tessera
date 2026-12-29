import { Show } from "solid-js";
import { Icon, Spinner, type IconName } from "../icons";

/** In front of a button's words on a card that waits: its sign, or its key while the card has the keyboard. */
export function NeedKey(props: { icon: IconName; key?: string; busy?: boolean }) {
  return (
    <span class="need-key" classList={{ keyed: !!props.key }}>
      <Show when={!props.busy} fallback={<Spinner size={14} />}>
        <Icon name={props.icon} size={16} />
        <Show when={props.key}><kbd aria-hidden="true">{props.key}</kbd></Show>
      </Show>
    </span>
  );
}
