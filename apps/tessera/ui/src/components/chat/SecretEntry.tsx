// A login or key the agent asks the person for (`save_secret` without a value). What is typed here goes
// straight to the vault, never into a message or a tool's arguments.
import { For, Show, createMemo, createResource, createSignal, createUniqueId, onCleanup, onMount } from "solid-js";
import type { SecurityInfo } from "../../proto/SecurityInfo";
import { cardAnswered, cardShown } from "../../lib/cardKeys";
import { keepUp, today } from "../../lib/saved";
import { call, state, type SessionState } from "../../lib/store";
import { loginOf, type LoginAsk } from "../../lib/transcript";
import { errorMessage, openSettings } from "../../lib/ui";
import { SecretInput } from "../SecretInput";
import { AnsweredLine, AskedLine } from "../board/AnsweredLine";
import { Icon } from "../icons";
import { NeedKey } from "./NeedKey";
import "../../styles/ask.css";

/** What it is for, in words. Cards from before have the variable's name there: "Login for weather station". */
const titleOf = (a: LoginAsk) =>
  a.title !== a.name ? a.title : `${a.kind === "login" ? "Login" : "Key"} for ${a.name.toLowerCase().replace(/_/g, " ")}`;

const siteOf = (a: LoginAsk) => {
  try {
    return a.url ? new URL(a.url).host : "";
  } catch {
    return "";
  }
};

/** Who in the chat asks, where more than one could. */
const askedBy = (s: SessionState, callId: string) => {
  if (s.info.kind !== "channel") return "";
  const e = s.entries.find((x) => x.kind === "assistant" && x.content.some((p) => p.type === "tool_call" && p.id === callId));
  return e?.kind === "assistant" && e.author ? `@${e.author.replace(/^@/, "")}` : "";
};

const varsOf = (a: LoginAsk) => (a.kind === "login" ? ["USERNAME", "PASSWORD"].map((f) => `${a.name}_${f}`) : [a.name]);

/** For whoever looks closer: under which names it is used, and where. */
function Facts(props: { ask: LoginAsk }) {
  const a = () => props.ask;
  return (
    <>
      <dl>
        <Show when={siteOf(a())}><dt>Site</dt><dd>{siteOf(a())}</dd></Show>
        <dt>Used as</dt>
        <dd><For each={varsOf(a())}>{(n, i) => <>{i() ? ", " : ""}<code>${n}</code></>}</For></dd>
        <dt>Works on</dt>
        <dd>{state.server?.name || "This server"}, no other computer</dd>
      </dl>
      <button type="button" class="link-btn" onClick={() => openSettings("secrets")}>Open Passwords &amp; keys</button>
    </>
  );
}

interface Props { session: SessionState; paneId: string; callId: string }

export function LoginCard(props: Props) {
  const ask = () => loginOf(props.session.results[props.callId])!;
  const [security] = createResource(() => call<SecurityInfo>({ method: "get_security" }));
  const [username, setUsername] = createSignal("");
  const [secret, setSecret] = createSignal("");
  const [here, setHere] = createSignal<boolean>();
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const id = createUniqueId();
  let card!: HTMLFormElement;
  const login = () => ask().kind === "login";
  const saving = () => security()?.secret_saving;
  /** For this chat alone, unless the person (or their settings) lets the others use it too. */
  const kept = () => saving() === "chat_only" || (here() ?? saving() !== "auto");

  onMount(() => cardShown(props.paneId, card));
  onCleanup(() => { if (busy()) cardAnswered(); });

  const save = async (e: Event) => {
    e.preventDefault();
    if (busy()) return;
    // The button and Enter go on to what is still empty.
    const empty = [...card.querySelectorAll<HTMLInputElement>(".sv .input")].find((i) => !i.value);
    if (!secret() || (empty && empty !== document.activeElement && e instanceof SubmitEvent && !e.submitter)) return empty?.focus();
    setBusy(true);
    setError("");
    try {
      const fields: Record<string, string> = login() ? { password: secret() } : { value: secret() };
      if (login() && username().trim()) fields.username = username().trim();
      if (login() && ask().url) fields.url = ask().url!;
      await call({ method: "save_chat_secret", params: { session_id: props.session.info.id, call_id: props.callId, fields, chat_only: kept() } });
      setSecret("");
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <form ref={card} class="need-card login" tabIndex={-1} aria-labelledby={id} onSubmit={(e) => void save(e)}>
      <p class="need-title" id={id}>
        <Icon name="lock" size={16} stroke={1.8} aria-label={login() ? "Needs a login:" : "Needs a key:"} />
        {titleOf(ask())}
      </p>
      <Show when={ask().reason || siteOf(ask()) || askedBy(props.session, props.callId)}>
        <p class="need-why">
          <Show when={ask().reason}><span>{ask().reason}</span></Show>
          <Show when={siteOf(ask())}>{(site) => <span class="need-where">for {site()}</span>}</Show>
          <Show when={askedBy(props.session, props.callId)}>{(by) => <span class="need-where">asked by {by()}</span>}</Show>
        </p>
      </Show>
      <div class="login-fields">
        <Show when={login()}>
          <SecretInput plain class="need-field" label="Username" placeholder="Username or email" value={username()} onInput={setUsername} />
        </Show>
        <SecretInput plain class={login() ? undefined : "need-field"} label={login() ? "Password" : "Key"} placeholder={login() ? "Password" : "Key"} secret value={secret()} onInput={setSecret} />
      </div>
      <Show when={error()}><p class="need-why danger-text" role="alert">{error()}</p></Show>
      <div class="need-actions">
        <button type="submit" class="btn btn-primary" disabled={busy()}><NeedKey icon="check" busy={busy()} />Save</button>
        <button type="button" class="btn btn-ghost need-details" aria-expanded={open()} onClick={() => setOpen(!open())}>
          Details<Icon name="chevronDown" size={14} />
        </button>
      </div>
      <p class="need-why">The AI never sees it</p>
      <Show when={open()}>
        <div class="need-more">
          <label class="login-keep">
            <input type="checkbox" checked={kept()} disabled={saving() === "chat_only"} onChange={(e) => setHere(e.currentTarget.checked)} />
            Only for this chat
          </label>
          <p>{kept() ? "It goes when the chat is deleted." : "Other chats may ask you to use it."}</p>
          <Facts ask={ask()} />
        </div>
      </Show>
    </form>
  );
}

/** In its place in the chat once it is over: saved (and since then maybe deleted), or left open when the person wrote on. */
export function LoginLine(props: Props) {
  const ask = () => loginOf(props.session.results[props.callId])!;
  const [late, setLate] = createSignal(false);
  keepUp();
  const now = createMemo(() => ask().saved ? today({ what: titleOf(ask()), how: "kept", var: varsOf(ask()).at(-1), at: props.session.results[props.callId].ts }) : undefined);
  const gone = () => now()?.how === "gone";
  const of = () => ({ prompt: now()?.what ?? titleOf(ask()), label: gone() ? "Deleted" : now() ? "Saved" : "Not given", open: !now() || gone(), options: [], own: "" });
  return (
    <Show when={ask().saved || !late()} fallback={<LoginCard {...props} />}>
      <Show when={!gone()} fallback={<AnsweredLine of={of()} />}>
        <AskedLine of={of()} onOpen={ask().saved ? undefined : () => setLate(true)}><Facts ask={ask()} /></AskedLine>
      </Show>
    </Show>
  );
}
