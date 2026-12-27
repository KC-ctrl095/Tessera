// Shared write-only input for the vault editor and secure chat entry. Values
// are local form state only, never fetched back from the vault.
import { Show, createSignal } from "solid-js";
import { toast } from "../lib/ui";
import { Icon } from "./icons";

function strength(v: string): { label: string; tone: "weak" | "fair" | "strong" } | null {
  if (!v) return null;
  let pool = 0;
  if (/[a-z]/.test(v)) pool += 26;
  if (/[A-Z]/.test(v)) pool += 26;
  if (/\d/.test(v)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(v)) pool += 32;
  const bits = v.length * Math.log2(Math.max(pool, 2));
  if (bits < 45) return { label: "Weak, easy to guess", tone: "weak" };
  if (bits < 70) return { label: "Fair", tone: "fair" };
  return { label: "Strong", tone: "strong" };
}

/** Paste. Only this button has it, so it isn't among the icons every screen loads. */
const Clipboard = () => (
  <svg class="icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9 5.5H7.3a1.8 1.8 0 0 0-1.8 1.8v11.4a1.8 1.8 0 0 0 1.8 1.8h9.4a1.8 1.8 0 0 0 1.8-1.8V7.3a1.8 1.8 0 0 0-1.8-1.8H15M10.2 3.5h3.6c.7 0 1.2.5 1.2 1.2v1.6c0 .7-.5 1.2-1.2 1.2h-3.6c-.7 0-1.2-.5-1.2-1.2V4.7c0-.7.5-1.2 1.2-1.2z" />
  </svg>
);

export function SecretInput(props: {
  value: string;
  onInput: (v: string) => void;
  secret?: boolean;
  placeholder?: string;
  type?: string;
  label: string;
  strength?: boolean;
  mono?: boolean;
  autofocus?: boolean;
  /** On a card: nothing beside the field, and the eye only once there is something to see. */
  plain?: boolean;
  class?: string;
}) {
  const [show, setShow] = createSignal(false);
  const s = () => (props.strength ? strength(props.value) : null);
  const paste = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) props.onInput(t.trim());
    } catch {
      toast({ level: "info", message: "Paste isn't allowed here. Use the keyboard (Ctrl V or long-press)." });
    }
  };
  return (
    <div class="sv">
      <div class="sv-row">
        <input
          class={`input ${props.class ?? ""}`}
          classList={{ mono: props.mono || (props.secret && (!props.plain || show())) }}
          type={props.secret && !show() ? "password" : props.type ?? "text"}
          value={props.value}
          placeholder={props.placeholder}
          aria-label={props.label}
          autocomplete={props.secret ? "new-password" : "off"}
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          autofocus={props.autofocus}
          data-1p-ignore
          data-lpignore="true"
          onInput={(e) => props.onInput(e.currentTarget.value)}
        />
        <Show when={props.secret && (!props.plain || props.value)}>
          <button type="button" class="icon-btn sm" aria-label={show() ? `Hide ${props.label}` : `Show ${props.label}`} data-tip={show() ? "Hide" : "Show what you're typing"} onClick={() => setShow(!show())}>
            <Icon name={show() ? "eyeOff" : "eye"} size={15} />
          </button>
        </Show>
        <Show when={!props.plain && typeof navigator !== "undefined" && !!navigator.clipboard?.readText}>
          <button type="button" class="icon-btn sm" aria-label={`Paste ${props.label}`} data-tip="Paste" onClick={() => void paste()}>
            <Clipboard />
          </button>
        </Show>
      </div>
      <Show when={s()}>
        <span class={`sv-strength ${s()!.tone}`}><i /><i /><i />{s()!.label}</span>
      </Show>
    </div>
  );
}
