// The settings and editor form controls. They load with the screens that use them, not on the
// first screen.
import { For, Show } from "solid-js";
import { Icon, type IconName } from "./icons";

export function Segmented<T extends string>(props: {
  value: T;
  options: { value: T; label: string; icon?: IconName; warn?: boolean }[];
  onChange: (v: T) => void;
  label: string;
  class?: string;
}) {
  return (
    <div class={"segmented" + (props.class ? " " + props.class : "")} role="radiogroup" aria-label={props.label}>
      {/* Choice values stay the same when a settings reply brings fresh option objects. */}
      <For each={props.options.map((o) => o.value)}>
        {(value) => {
          const o = () => props.options.find((o) => o.value === value)!;
          return (
            <button
              type="button"
              role="radio"
              aria-checked={props.value === value}
              classList={{ active: props.value === value, warn: !!o().warn }}
              onClick={() => props.onChange(value)}
            >
              <Show when={o().icon}>
                <Icon name={o().icon!} size={15} />
              </Show>
              <span>{o().label}</span>
            </button>
          );
        }}
      </For>
    </div>
  );
}
