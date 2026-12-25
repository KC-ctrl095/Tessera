// A key or login typed into the chat went to Passwords & keys (or stays
// with this chat), and the conversation keeps only its `$NAME`. Where that
// was in a message a mark says so (lib/marks.ts); this is the calm line for
// what has none: a login the agent saved, a password in a goal or an answer.
// With "Ask me first" it is a small card instead, asking whether to save it
// (Save / Don't save); the server then rewrites the notice to say which.
import { For, Show, createMemo, createSignal } from "solid-js";
import type { ChatSecretChoice } from "../../proto/ChatSecretChoice";
import type { SavedSecrets } from "../../lib/marks";
import { keepUp, today } from "../../lib/saved";
import { api } from "../../lib/store";
import { openSettings, toastError } from "../../lib/ui";
import { Icon, Spinner } from "../icons";
import "../../styles/secret-notice.css";
export { savedSecrets } from "../../lib/marks";

const LABEL: Record<SavedSecrets["how"], string> = {
  saved: "Saved to Passwords & keys",
  known: "Kept out of the chat",
  kept: "Kept for this chat only",
  ask: "Save to Passwords & keys?",
};
const GONE: Record<SavedSecrets["how"], string> = {
  saved: "removed from this chat",
  known: "already stored",
  kept: "not saved to Passwords & keys",
  ask: "",
};

/** `sessionId`: the chat it's in (needed to answer a card); `ts`: when it came. */
export function SecretNotice(props: { saved: SavedSecrets; text: string; sessionId?: string; ts?: number }) {
  const s = () => props.saved;
  /** What was saved: its label, else how many, else its kind. */
  const what = () =>
    s().what || (s().names.length > 1 ? `${s().names.length} secrets` : s().how === "known" ? "" : s().kind === "login" ? "Login" : s().kind === "custom" ? "Values" : "Token");
  const chips = () => (s().vars.length ? s().vars : s().names);
  return (
    <Show when={s().how === "ask" && props.sessionId} fallback={<SecretLine {...props} what={what()} chips={chips()} />}>
      <SecretAsk {...props} sessionId={props.sessionId!} what={what()} chips={chips()} />
    </Show>
  );
}

function SecretLine(props: { saved: SavedSecrets; text: string; what: string; chips: string[]; ts?: number }) {
  const s = () => props.saved;
  keepUp();
  /** What is still there of it, as it is called now. */
  const left = createMemo(() => props.chips.map((v) => today({ what: s().what, how: s().how === "known" ? "saved" : s().how as "saved", var: v, at: props.ts })).filter((m) => m.how !== "gone"));
  return (
    <div class="small-line secret-saved" role="note" title={left().length ? props.text : undefined}>
      <Icon name="lock" size={14} />
      <span>
        <b class="secret-saved-label">{left().length ? LABEL[s().how] : "Deleted"}</b>{" "}
        <span class="secret-saved-what">{(s().names.length === 1 && left()[0]?.what) || props.what}</span>
        <Show when={left().length}>
          {" "}
          <span class="secret-saved-names">
            <For each={left()}>{(m) => <code class="var-chip">${m.var}</code>}</For>
          </span>{" "}
          {GONE[s().how]}{" "}
          <button type="button" class="link-btn" onClick={() => openSettings("secrets")}>Manage</button>
        </Show>
      </span>
    </div>
  );
}

/** "Ask me first": save it to Passwords & keys, or leave it with this chat. */
function SecretAsk(props: { saved: SavedSecrets; text: string; sessionId: string; what: string; chips: string[] }) {
  const [busy, setBusy] = createSignal<ChatSecretChoice | null>(null);
  const decide = async (choice: ChatSecretChoice) => {
    if (busy()) return;
    setBusy(choice);
    try {
      // The server rewrites this notice (entries_changed), which replaces the card.
      await api.decideChatSecret(props.sessionId, props.saved.names[0], choice);
    } catch (e) {
      toastError(e, "Couldn't do that");
      setBusy(null);
    }
  };
  return (
    <div class="secret-ask" role="group" aria-label="Save to Passwords & keys?" title={props.text}>
      <div class="secret-ask-head">
        <span class="secret-saved-glyph" aria-hidden="true">
          <Icon name="lock" size={12} />
        </span>
        <span class="secret-ask-title">Save to Passwords &amp; keys?</span>
      </div>
      <div class="secret-ask-what">
        <Show when={props.what}>
          <span class="secret-saved-what">{props.what}</span>
        </Show>
        <span class="secret-saved-names">
          <For each={props.chips}>{(v) => <code class="var-chip">${v}</code>}</For>
        </span>
      </div>
      <p class="secret-ask-help">Taken out of your message. Keep it here and it goes when you delete this chat.</p>
      <p class="secret-ask-help">Saving lets other eligible chats use it on this server, not on your other computers.</p>
      <div class="secret-ask-actions">
        <button type="button" class="btn btn-sm btn-primary" disabled={!!busy()} onClick={() => void decide("save")}>
          <Show when={busy() === "save"} fallback={<Icon name="lock" size={13} />}>
            <Spinner size={13} />
          </Show>
          Save
        </button>
        <button type="button" class="btn btn-sm" disabled={!!busy()} onClick={() => void decide("chat_only")}>
          <Show when={busy() === "chat_only"}>
            <Spinner size={13} />
          </Show>
          Keep in this chat
        </button>
      </div>
    </div>
  );
}
