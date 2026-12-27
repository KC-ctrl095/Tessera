// What happens to a password or key typed in a chat (`secret_saving`): saved at
// once, after asking, or not at all (kept for that chat). On Passwords & keys,
// under the switch that takes them out of chats.
import type { SecretSaving } from "../../proto/SecretSaving";
import { Segmented } from "../controls";
import { Row } from "./kit";

/** The choices for `secret_saving`, in plain words. */
export const SAVING: { value: SecretSaving; label: string; hint: string }[] = [
  { value: "auto", label: "Save it", hint: "It is saved below, and each chat asks before it first uses it." },
  { value: "ask", label: "Ask me", hint: "The chat asks whether to save it. Until then only that chat can use it." },
  { value: "chat_only", label: "Don't save", hint: "Only that chat can use it, and it goes with the chat." },
];

export function SavingChoice(props: { value: SecretSaving; busy: boolean; onChange: (v: SecretSaving) => void }) {
  const chosen = () => SAVING.find((o) => o.value === props.value) ?? SAVING[0];
  return (
    <Row title="When you type one in a chat" col help={<span class="cred-saving-hint">{chosen().hint}</span>}
      details={chosen().value === "auto" ? <p>A chat on YOLO doesn't ask. What you type in a bot's chat that bot can use.</p> : undefined}>
      <Segmented<SecretSaving> class="cred-saving-seg" label="When you type one in a chat" value={props.value}
        options={SAVING} onChange={(v) => props.busy || v === props.value || props.onChange(v)} />
    </Row>
  );
}
