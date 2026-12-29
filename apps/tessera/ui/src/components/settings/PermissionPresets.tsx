import { For, Show, createUniqueId } from "solid-js";
import { PERMISSIONS } from "../../lib/actions";
import type { PermissionMode } from "../../proto/PermissionMode";
import { Icon } from "../icons";
import "../../styles/ux-safe.css";

const captions: Partial<Record<PermissionMode, string>> = {
  ask: "Confirm edits & commands",
  auto: "Acts without asking",
  read_only: "No edits or commands",
};

export function PermissionPresets(props: {
  label: string;
  value: PermissionMode;
  pending?: boolean;
  disabled?: boolean;
  onChange: (value: PermissionMode) => void;
}) {
  const permissionGroup = createUniqueId();
  let presetGrid!: HTMLDivElement;
  return (
    <div ref={presetGrid} class="perm-grid safe-presets" role="radiogroup" aria-label={props.label} aria-busy={props.pending}>
      <For each={PERMISSIONS}>
        {(p) => (
          <label class="perm-card" classList={{ on: props.value === p.value, yolo: p.value === "auto" }}>
            <input type="radio" name={permissionGroup} value={p.value} checked={props.value === p.value} aria-disabled={props.pending || props.disabled}
              aria-label={`${p.label}. ${p.short}`}
              onChange={(e) => {
                e.currentTarget.checked = false;
                for (const radio of presetGrid.querySelectorAll<HTMLInputElement>("input")) radio.checked = radio.value === props.value;
                if (!props.pending && !props.disabled) props.onChange(p.value);
              }} />
            <span class="perm-top">
              <Icon name={p.icon} size={15} />
              <span class="perm-label">{p.label}</span>
              <Show when={props.value === p.value}><Icon name="check" size={13} class="perm-check" /></Show>
            </span>
            <span class="perm-desc">{captions[p.value] ?? p.short}</span>
          </label>
        )}
      </For>
    </div>
  );
}
