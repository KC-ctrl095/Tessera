// Settings → Models: connecting model services, which model does what, each service's models.
import { For, Index, Show, createEffect, createResource, createSignal, on, type JSX } from "solid-js";
import type { HelperSettings } from "../../proto/HelperSettings";
import type { ModelInfo } from "../../proto/ModelInfo";
import type { ModelRef } from "../../proto/ModelRef";
import type { ModelRole } from "../../proto/ModelRole";
import type { ModelRoles } from "../../proto/ModelRoles";
import type { ProviderInfo } from "../../proto/ProviderInfo";
import type { ProviderKind } from "../../proto/ProviderKind";
import type { SmallMode } from "../../proto/SmallMode";
import { accountShort, api, call, modelLabel, modelsRefreshing, providersTick, refreshProviders, reloadModels, setState, state } from "../../lib/store";
import { factSource, inUse } from "../../lib/model-facts";
import { PriceRow } from "./Pricing";
import { connectProvider, saveUnasked } from "../../lib/connectProvider";
import { clampThinking, shortLabel, thinkingLabel } from "../../lib/thinking";
import { confirmDialog, errorMessage, promptDialog, toast, toastError } from "../../lib/ui";
import { holdUnsaved, leaveForm } from "../../lib/unsaved";
import { fmtTokens, plural } from "../../lib/util";
import { whenIn } from "../../lib/when";
import { Icon, Spinner } from "../icons";
import { GuideLink } from "../Guide";
import { Popover, Toggle } from "../primitives";
import { Segmented } from "../controls";
import { ModelMenu } from "../chat/Pickers";
import { LimitField, parseLimit, rememberDefaults } from "../chat/HelperLimits";
import ChatGptSignIn from "../signin/ChatGpt";
import ClaudeSignIn from "../signin/Claude";
import { keptSignIn } from "../../lib/signin";
import { Advanced, Card, Row, Scope, SwitchRow, Unfold } from "./kit";
import "../../styles/ux-model.css";

/** Sizes offered for how much of a chat a model reads, and for its longest reply. */
const ROOMS = [32_000, 64_000, 128_000, 256_000, 512_000, 1_000_000];
const REPLIES = [4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000];

/** One size of one model: automatic (what that comes to now), or the user's own. */
function SizeSelect(props: {
  method: "set_model_room" | "set_model_reply";
  model: ModelInfo;
  provider: string;
  label: string;
  automatic: number;
  set?: number;
  sizes: number[];
  /** What 0 stands for: all of the window. */
  all?: number;
}) {
  const value = () => (props.set == null ? "" : String(props.set));
  /** Not what automatic comes to anyway, but always the user's own. */
  const sizes = () => [...new Set([...props.sizes.filter((n) => Math.abs(n / props.automatic - 1) > 0.05), ...(props.set ? [props.set] : [])])].sort((a, b) => a - b);
  const save = async (el: HTMLSelectElement) => {
    const was = value();
    try {
      await call<null>({ method: props.method, params: { provider: props.provider, model: props.model.id, ...(el.value ? { tokens: Number(el.value) } : {}) } });
      await refreshProviders();
    } catch (e) {
      el.value = was;
      toastError(e);
    }
  };
  return (
    <label class="model-small">
      <span class="model-small-name">{props.label}</span>
      <select class="input" aria-label={`${props.label} for ${props.model.name}`} value={value()} onChange={(e) => void save(e.currentTarget)}>
        <option value="">Automatic ({fmtTokens(props.automatic)})</option>
        <For each={sizes()}>{(n) => <option value={String(n)}>{fmtTokens(n)}</option>}</For>
        <Show when={props.all}>{(n) => <option value="0">All of it ({fmtTokens(n())})</option>}</Show>
      </select>
    </label>
  );
}

const KIND_LABEL: Record<ProviderKind, string> = {
  openai_chat: "Custom",
  openai_responses: "OpenAI",
  openai_codex: "ChatGPT sign-in",
  anthropic: "Anthropic",
  claude_code: "Your Claude Code",
};

/** "https://api.anthropic.com/v1" → "api.anthropic.com" (the address as a person says it). */
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const PRESETS: { name: string; id: string; url: string; kind: ProviderKind; hint: string }[] = [
  { name: "llama.cpp", id: "llamacpp", url: "http://127.0.0.1:8080/v1", kind: "openai_chat", hint: "On your server" },
  { name: "Ollama", id: "ollama", url: "http://127.0.0.1:11434/v1", kind: "openai_chat", hint: "On your server" },
  { name: "LM Studio", id: "lmstudio", url: "http://127.0.0.1:1234/v1", kind: "openai_chat", hint: "On your server" },
  { name: "vLLM", id: "vllm", url: "http://127.0.0.1:8000/v1", kind: "openai_chat", hint: "On your server" },
  { name: "OpenRouter", id: "openrouter", url: "https://openrouter.ai/api/v1", kind: "openai_chat", hint: "API key" },
  { name: "OpenAI", id: "openai", url: "https://api.openai.com/v1", kind: "openai_responses", hint: "API key" },
];

/**
 * Settings → Models: the one control for the model new chats use, the services
 * connected (one line each; what unfolds holds the models, simpler instructions
 * for small models, sign out and remove), connecting another, and under them
 * the models for titles, summaries and memory. Usage has a section of its own.
 */
export function ModelsTab() {
  const [form, setForm] = createSignal<"openai" | "local" | "anthropic" | "claude" | "chatgpt" | "more-chatgpt" | "more-claude" | null>(null);
  /** A Claude account just added: its sign-in stays open here until it is ready. */
  const [newClaude, setNewClaude] = createSignal<string | null>(null);
  /** The account being signed in on its own card. */
  const [signing, setSigning] = createSignal<string | null>(null);
  /** Connecting another service: open by itself while nothing is connected. */
  const [connecting, setConnecting] = createSignal(false);
  const accounts = () => state.providers.filter(inUse);
  const readyCount = () => state.providers.filter(p => p.authenticated && !p.offline).length;
  const showConnect = () => connecting() || form() === "chatgpt" || (state.providersLoaded && !accounts().length);
  const [refreshFailed, setRefreshFailed] = createSignal(false);
  const checkModels = async () => setRefreshFailed(!(await reloadModels(true)));

  const codex = () => state.providers.find((p) => p.kind === "openai_codex");
  const codexId = () => codex()?.id ?? "openai-codex";
  // One that was going on (the phone had ended the app behind its browser) is there again.
  createEffect(on(() => state.providersLoaded, (loaded) => {
    if (!loaded) return;
    const id = state.providers.find((p) => p.kind === "openai_codex" && keptSignIn(p.id))?.id;
    if (id && accounts().some((p) => p.id === id)) setSigning(id);
    else if (id || keptSignIn(codexId())) (setConnecting(true), setForm("chatgpt"));
  }));
  /** The user's own Claude Code, once it is installed and signed in on the server. */
  const claudeReady = () => state.providers.some((p) => p.kind === "claude_code" && p.authenticated);
  const done = () => {
    setForm(null);
    setNewClaude(null);
    setConnecting(false);
  };
  /** Another account was added: each signs in at once, ChatGPT on its own page, Claude right here. */
  const accountAdded = (p: ProviderInfo) => {
    if (p.kind === "openai_codex") {
      done();
      setSigning(p.id);
    } else {
      setForm(null);
      setNewClaude(p.id);
    }
  };

  /** One way to connect: what it asks for opens under its own line. */
  const Way = (w: { form: NonNullable<ReturnType<typeof form>>; title: string; help: string; children?: JSX.Element }) => (
    <>
      <button type="button" class="connect-card-btn" aria-expanded={form() === w.form} onClick={() => setForm(form() === w.form ? null : w.form)}>
        <span class="cc-text">
          <span class="cc-title">{w.title}</span>
          <span class="cc-sub">{w.help}</span>
        </span>
        <Unfold />
      </button>
      <Show when={form() === w.form}>{w.children}</Show>
    </>
  );

  return (
    <div class="stack ux-model-settings">
      <DefaultModelCard />

      <div class="stack models-connected">
        <Scope label="Accounts and services">
          <Show when={accounts().length || !showConnect()}>
            <button type="button" class="btn" aria-expanded={showConnect()} onClick={() => { setConnecting(!connecting()); setForm(null); }}>
              <Icon name={showConnect() ? "x" : "plus"} size={14} /> {showConnect() ? "Close" : "Connect"}
            </button>
          </Show>
        </Scope>
        <Show when={showConnect()}>
          <Card class="models-connect">
            <Show when={state.providersLoaded && !readyCount()}>
              <p class="setting-help models-none">Nothing is ready to use. {accounts().length ? "Reconnect a service below, or connect a new one." : "Connect an account, API key or local model server."}</p>
            </Show>
            <h5 class="model-connect-label">Use a subscription</h5>
            <div class="connect-grid">
              {/* (Signed in, it stays until it has said so.) */}
              <Show when={form() === "chatgpt" || !accounts().some((p) => p.kind === "openai_codex")}>
                <Way form="chatgpt" title="Sign in with ChatGPT" help="Your ChatGPT plan's models">
                  <ChatGptSignIn provider={codexId()} onDone={done} />
                </Way>
              </Show>
              <Show when={form() !== "chatgpt" && codex()?.authenticated}>
                <Way form="more-chatgpt" title="Another ChatGPT account" help="A second plan, such as one for work">
                  <AccountForm kind="openai_codex" onAdded={accountAdded} onCancel={() => setForm(null)} />
                </Way>
              </Show>
              <Show when={!claudeReady()} fallback={
                <Way form="more-claude" title="Another Claude account" help="A second plan, such as one for work">
                  <AccountForm kind="claude_code" onAdded={accountAdded} onCancel={() => setForm(null)} />
                </Way>
              }>
                <Way form="claude" title="Your Claude plan" help="Claude Pro or Max, through your own Claude Code">
                  <ClaudeSignIn onDone={done} />
                  <ClaudeGuide />
                </Way>
              </Show>
              <Show when={newClaude()} keyed>
                {(id) => (
                  <>
                    <h5 class="model-connect-label">Sign in to {state.providers.find((p) => p.id === id)?.name}</h5>
                    <ClaudeSignIn provider={id} onDone={done} />
                    <ClaudeGuide />
                  </>
                )}
              </Show>
            </div>
            <h5 class="model-connect-label">Use an API key</h5>
            <div class="connect-grid">
              <Way form="anthropic" title="Anthropic API key" help="Claude models"><AnthropicForm onDone={done} /></Way>
              <Way form="openai" title="Another API service" help="OpenAI, OpenRouter or another one"><OpenAIForm onDone={done} local={false} /></Way>
            </div>
            <h5 class="model-connect-label">Use a local server</h5>
            <div class="connect-grid">
              <Way form="local" title="Local model server" help="Models on a computer you can reach"><OpenAIForm onDone={done} local /></Way>
            </div>
          </Card>
        </Show>
        <Show when={accounts().length}>
          <Card class="models-accounts">
            <div id="model-accounts" data-setting-anchor tabIndex={-1} role="group" aria-label="Models and accounts">
              <For each={accounts()}>{(p) => <ProviderCard p={p} signing={signing() === p.id} onSign={(on) => setSigning(on ? p.id : null)} />}</For>
            </div>
            <AccountsRow />
            <div class="models-foot">
              {/* New ones show up on their own; this is for who can't wait. */}
              <button type="button" class="btn btn-ghost" disabled={modelsRefreshing()} onClick={() => void checkModels()}
                data-tip="Asks your connected services for their model lists. It doesn't load local models.">
                <Show when={modelsRefreshing()} fallback={<Icon name="refresh" size={14} />}><Spinner size={13} /></Show>
                Look for new models
              </button>
              <span role="status">{refreshFailed() ? "Couldn't check for models. Try again." : ""}</span>
            </div>
          </Card>
        </Show>
      </div>

      <RememberedThinking />

      <Advanced label="Background models" openFor={["background-titles-model", "background-memory-model"]}>
        <RolesSection others />
      </Advanced>
      <Advanced label="Helpers by default" openFor={["helpers-by-default"]}>
        <HelpersCard />
      </Advanced>

    </div>
  );
}

function RememberedThinking() {
  const remembered = () => state.providers.flatMap(p => p.models.filter(m => m.last_thinking != null).map(m => ({ p, m })));
  return (
    <Advanced label="Starting thinking levels" openFor={["remembered-thinking"]}>
      <Card class="remembered-levels">
        <Row id="remembered-thinking" title="Thinking effort for new chats"
          help="What you last chose in a chat, for each model."
          details="A chat that already runs keeps its own. A model you never chose a level for starts at its own usual one. A remembered level can't be cleared on its own, only changed.">
          <Show when={!remembered().length}><span class="setting-fact">None yet</span></Show>
        </Row>
        <For each={remembered()}>{({p, m}) => (
          <Row title={m.name} help={p.name}>
            <span class="setting-fact" title={`The model's own: ${shortLabel(thinkingLabel(m.default_thinking, m))}`}>{shortLabel(thinkingLabel(clampThinking(m.last_thinking!, m.thinking ?? [], m.default_thinking), m))}</span>
          </Row>
        )}</For>
      </Card>
    </Advanced>
  );
}

// ── Helpers (subagents): the limits of chats that set none ─────────────────

/** Plain number fields; a chat changes its own in Chat options (hidden on a server too old to say). */
function HelpersCard() {
  const [helpers, { mutate }] = createResource(() => api.getHelpers().catch(() => null));
  type Key = "at_once" | "steps" | "minutes";
  const [text, setText] = createSignal({ at_once: "", steps: "", minutes: "" });
  const [none, setNone] = createSignal({ at_once: false, steps: false, minutes: false });
  const [busy, setBusy] = createSignal(false);
  const [turning, setTurning] = createSignal(false);
  const enabled = () => helpers()?.enabled ?? helpers()?.at_once !== 0;
  const keys: Key[] = ["at_once", "steps", "minutes"];
  const fill = (h: HelperSettings) => {
    rememberDefaults(h);
    setText({ at_once: h.at_once ? String(h.at_once) : "", steps: h.steps ? String(h.steps) : "", minutes: h.minutes ? String(h.minutes) : "" });
    setNone({ at_once: h.at_once === 0 && h.enabled === true, steps: h.steps === 0, minutes: h.minutes === 0 });
  };
  createEffect(on(helpers, (h) => h && fill(h)));
  const dirty = () => {
    const h = helpers();
    return !!h && keys.some((k) => none()[k] !== (k === "at_once" ? h.at_once === 0 && h.enabled === true : h[k] === 0) || (!none()[k] && text()[k] !== String(h[k] || "")));
  };
  holdUnsaved(dirty);
  /** On and off count at once; the numbers are kept with Save. Off forgets how many, so on begins with the usual number. */
  const turn = async (on: boolean) => {
    const h = helpers();
    if (!h || busy()) return;
    setBusy(true);
    setTurning(true);
    try {
      mutate(await api.setHelpers(on ? h.at_once || h.default : 0, h.steps ?? undefined, h.minutes ?? undefined, on));
    } catch (e) {
      toastError(e, "Couldn't change it");
    } finally {
      setBusy(false);
      setTurning(false);
    }
  };
  const save = async () => {
    const h = helpers();
    if (!h || busy() || !dirty()) return;
    const values = keys.map((k) => none()[k] ? 0 : parseLimit(text()[k], h.max));
    if (values.some((v, i) => v === undefined || (v === null && h[keys[i]] != null))) {
      toast({ level: "error", message: `Each needs a whole number from 1 to ${h.max}, or No limit.` });
      return;
    }
    setBusy(true);
    try {
      mutate(await api.setHelpers(values[0]!, values[1] ?? undefined, values[2] ?? undefined, true));
    } catch (e) {
      toastError(e, "Couldn't change it");
    } finally {
      setBusy(false);
    }
  };
  const field = (key: Key, label: string, unit: string) => (
    <LimitField label={label} unit={unit} max={helpers()?.max} value={text()[key]} none={none()[key]}
      onNone={helpers()?.capacity != null ? (on) => setNone({ ...none(), [key]: on }) : undefined}
      onInput={(v) => setText({ ...text(), [key]: v })} onEnter={() => void save()} />
  );
  return (
    <Show when={helpers()}>
      {(h) => (
        <Card class="helpers-card">
          <SwitchRow id="helpers-by-default" title="Can new chats use helpers?"
            help="These limits apply when a chat hasn't set its own."
            details={`More helpers use more of your plan and of this server. The server's usual per-chat maximum is ${h().default}. Claude Code's own helpers follow Claude's rules.`}
            checked={enabled()} saving={turning()} disabled={busy()} onChange={(on) => void turn(on)} />
          <Show when={enabled()}>
            <div class="hl-fields">
              {field("at_once", "At once in a chat", "helpers")}
              <Show when={h().steps != null}>{field("steps", "Steps for each", "steps")}</Show>
              <Show when={h().minutes != null}>{field("minutes", "Time for each", "min")}</Show>
              <Show when={keys.some((k) => none()[k])}>
                <p class="hl-warn">Without a limit, helpers keep going until they're done. That can use a lot of your plan or credits.</p>
              </Show>
              <Show when={h().capacity}>
                <p class="hl-note">Your server runs up to {h().capacity} helpers at once across all chats; more wait their turn. Claude Code's own helpers follow Claude's rules.</p>
              </Show>
              <div class="hl-acts">
                <button type="button" class="btn btn-primary" disabled={busy() || !dirty()} onClick={() => void save()}>Save</button>
              </div>
            </div>
          </Show>
        </Card>
      )}
    </Show>
  );
}

// ── Model roles (default, utility, memory…) ──────────────────────────────

/** The server's roles; `false` when it has none (an older server). */
const [roles, setRoles] = createSignal<ModelRole[] | null | false>(null);
async function loadRoles() {
  try {
    setRoles((await api.getModelRoles()).roles);
  } catch {
    setRoles(false);
  }
}

const refLabel = (r: ModelRef | undefined) => (r ? modelLabel(r) : "");
const parseRef = (v: string): ModelRef | null => {
  const i = v.indexOf("/");
  return i > 0 ? { provider: v.slice(0, i), model: v.slice(i + 1) } : null;
};

/** What an unset role falls back to, in words ("Same as Utility", "Same as each chat"). */
function fallbackOf(role: ModelRole, all: ModelRole[]): string {
  if (role.name === "default") return "Automatic";
  if (role.name === "memory") {
    const util = all.find((r) => r.name === "utility");
    if (util?.resolved) return `Same as ${PLAIN.utility.title.toLowerCase()}`;
  }
  return "Same as each chat";
}

/** How a role's current setting reads: a model, another role, or its fallback. */
function roleValue(role: ModelRole, all: ModelRole[]): { main: string; sub?: string; unset: boolean } {
  const v = role.value?.trim();
  if (!v) {
    const main = fallbackOf(role, all);
    return { main, sub: role.resolved ? refLabel(role.resolved) : undefined, unset: true };
  }
  if (v.startsWith("@")) {
    const other = all.find((r) => r.name === v.slice(1) || (v === "@fast" && r.name === "utility"));
    return { main: `Same as ${other ? (PLAIN[other.name]?.title.toLowerCase() ?? other.label) : v.slice(1)}`, sub: role.resolved ? refLabel(role.resolved) : undefined, unset: false };
  }
  const ref = parseRef(v);
  // Its AI was removed: the server goes on naming it, but nothing is chosen any more.
  if (ref && state.providersLoaded && !state.providers.some((p) => p.id === ref.provider)) return { main: role.name === "default" ? "None yet" : fallbackOf(role, all), unset: true };
  return { main: ref ? modelLabel(ref) : v, sub: ref ? state.providers.find((p) => p.id === ref.provider)?.name ?? ref.provider : undefined, unset: false };
}

/** Tessera's own roles, in plain words (the server's names are for the config file). */
const PLAIN: Record<string, { title: string; help: string }> = {
  default: { title: "Model for new chats", help: "Chats you already have keep theirs, and bots their own." },
  utility: { title: "Titles and summaries", help: "Also reads web pages for extracts. The service you pick gets those texts." },
  memory: { title: "Review chats for memory", help: "Finds what is worth remembering. The service you pick gets the chats it reads." },
};

/** The roles besides the default (titles and summaries, memory, the user's own), under Models › More. */
function RolesSection(props: { others?: boolean }) {
  if (roles() === null) void loadRoles();
  const list = () => {
    const r = roles();
    return r ? r.filter((x) => !props.others || x.name !== "default") : [];
  };
  return (
    <Show when={list().length && state.providers.some((p) => p.authenticated)} fallback={<p class="muted small">Connect a model service first.</p>}>
      <Card class="roles">
        {/* By position: a reload of the roles (any providers_changed) keeps an open picker open. */}
        <Index each={list()}>{(r) => <RoleRow role={r()} all={roles() || []} />}</Index>
      </Card>
    </Show>
  );
}

/**
 * The model new chats use: the one control for it. Through the default role
 * where the server has roles, else (an older server) set directly.
 */
function DefaultModelCard() {
  if (roles() === null) void loadRoles();
  // Changed elsewhere (another device, the terminal): the server says the providers changed.
  createEffect(on(providersTick, () => void loadRoles(), { defer: true }));
  const role = () => (roles() || []).find((r) => r.name === "default");
  return (
    <Card class="default-model">
      <Show when={role()} fallback={<LegacyDefaultRow />}>
        {(r) => <RoleRow role={r()} all={roles() || []} />}
      </Show>
    </Card>
  );
}

/** An older server without roles: the default model, picked from the model menu. */
function LegacyDefaultRow() {
  const [anchor, setAnchor] = createSignal<HTMLElement | null>(null);
  const current = () => state.server?.default_model ?? null;
  const set = async (m: ModelRef) => {
    setAnchor(null);
    try {
      await api.setDefaultModel(m);
      if (state.server) setState("server", "default_model", m);
      toast({ level: "success", message: "New chats use it now", timeout: 1800 });
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <div class="setting-row role-row" data-role="default" id="new-chat-model" tabIndex={-1} role="group" aria-label="Model for new chats">
      <div class="setting-text">
        <div class="setting-title">{PLAIN.default.title}</div>
        <div class="setting-help">{PLAIN.default.help}</div>
      </div>
      <button type="button" class="role-pick" aria-haspopup="menu" aria-expanded={!!anchor()} aria-label={`${PLAIN.default.title}: ${current() ? modelLabel(current()!) : "none"}`} onClick={(e) => setAnchor(anchor() ? null : e.currentTarget)}>
        <span class="role-pick-text">
          <span class="role-pick-main">{current() ? modelLabel(current()!) : "Pick one"}</span>
        </span>
        <Icon name="chevronDown" size={13} class="chip-chev" />
      </button>
      <Show when={anchor()}>
        <Popover anchor={anchor()!} placement="bottom-end" onClose={() => setAnchor(null)} class="pop-model" label={PLAIN.default.title}>
          <ModelMenu current={current()} scope="New chats" manage={false} allowOffline onSelect={(m) => void set(m)} onClose={() => setAnchor(null)} />
        </Popover>
      </Show>
    </div>
  );
}

function RoleRow(props: { role: ModelRole; all: ModelRole[] }) {
  const [anchor, setAnchor] = createSignal<HTMLElement | null>(null);
  const [busy, setBusy] = createSignal(false);
  const shown = () => roleValue(props.role, props.all);
  const current = (): ModelRef | null => {
    const v = props.role.value?.trim();
    return v && !v.startsWith("@") ? parseRef(v) : props.role.name === "default" ? props.role.resolved ?? null : null;
  };
  const set = async (value: string | null) => {
    setAnchor(null);
    setBusy(true);
    try {
      // `provider/model` or `@other-role`; left out, the role falls back again.
      const next = await call<ModelRoles>({ method: "set_model_role", params: { role: props.role.name, ...(value ? { model: value } : {}) } });
      setRoles(next.roles);
      // New chats pick the default up from the server info.
      const def = next.roles.find((r) => r.name === "default")?.resolved;
      if (props.role.name === "default" && def && state.server) setState("server", "default_model", def);
    } catch (e) {
      toastError(e, "Could not change the model");
    } finally {
      setBusy(false);
    }
  };
  const canClear = () => props.role.name !== "default" && !!props.role.value;
  return (
    <div class="setting-row role-row" data-role={props.role.name}
      id={{ default: "new-chat-model", utility: "background-titles-model", memory: "background-memory-model" }[props.role.name]} tabIndex={-1}
      role="group" aria-label={PLAIN[props.role.name]?.title ?? props.role.label}>
      <div class="setting-text">
        <div class="setting-title">{PLAIN[props.role.name]?.title ?? props.role.label}</div>
        <div class="setting-help">{PLAIN[props.role.name]?.help ?? props.role.description}</div>
        <Show when={props.role.retired}><div class="setting-help" role="note">No longer listed by this provider. {props.role.replacement ? `Try ${props.role.replacement.model}.` : "Choose another model."}</div></Show>
      </div>
      <button
        type="button"
        class="role-pick"
        classList={{ unset: shown().unset }}
        aria-haspopup="menu"
        aria-expanded={!!anchor()}
        aria-label={`${PLAIN[props.role.name]?.title ?? props.role.label}: ${shown().main}`}
        disabled={busy()}
        onClick={(e) => setAnchor(anchor() ? null : e.currentTarget)}
      >
        <span class="role-pick-text">
          <span class="role-pick-main">{shown().main}</span>
          <Show when={shown().sub}>
            <span class="role-pick-sub">{shown().sub}</span>
          </Show>
        </span>
        <Show when={busy()} fallback={<Icon name="chevronDown" size={13} class="chip-chev" />}>
          <Spinner size={12} />
        </Show>
      </button>
      <Show when={anchor()}>
        <Popover anchor={anchor()!} placement="bottom-end" onClose={() => setAnchor(null)} class="pop-model" label={props.role.label}>
          <ModelMenu
            current={current()}
            manage={false}
            scope={props.role.name === "default" ? "New chats" : PLAIN[props.role.name]?.title ?? props.role.label}
            allowOffline
            onSelect={(m) => void set(`${m.provider}/${m.model}`)}
            onClose={() => setAnchor(null)}
            before={
              <Show when={props.role.name !== "default"}>
                <div class="model-group">
                  <button
                    type="button"
                    class="menu-item model-item"
                    classList={{ selected: !props.role.value }}
                    role="menuitemradio"
                    aria-checked={!props.role.value}
                    onClick={() => (canClear() ? void set(null) : setAnchor(null))}
                  >
                    <span class="menu-text">
                      <span class="menu-label">{fallbackOf({ ...props.role, value: undefined }, props.all)}</span>
                      <span class="menu-desc">{props.role.name === "memory" ? "The model for titles if it has one, else each chat's own" : "Each chat's own model"}</span>
                    </span>
                    <Show when={!props.role.value}>
                      <Icon name="check" size={15} class="menu-check" />
                    </Show>
                  </button>
                </div>
              </Show>
            }
          />
        </Popover>
      </Show>
    </div>
  );
}

const ClaudeGuide = () => (
  <GuideLink name="claude-code" class="link-btn signin-guide">
    What Tessera does with your Claude account
  </GuideLink>
);

function ProviderCard(props: { p: ProviderInfo; signing: boolean; onSign: (on: boolean) => void }) {
  const [open, setOpen] = createSignal(false);
  /** Signed in: it says so for a moment, and nothing is left to press. */
  const [signed, setSigned] = createSignal(false);
  const p = () => props.p;
  /** The user's own Claude Code, which signs in by itself, in its own terminal right here. */
  const cc = () => p().kind === "claude_code";
  const [keyForm, setKeyForm] = createSignal(false);
  const officialAnthropic = () => p().kind === "anthropic" && p().base_url.replace(/\/+$/, "") === "https://api.anthropic.com";
  const [ccInfo, { mutate: setCcInfo }] = createResource(
    () => (cc() ? p().id : null),
    (id) => api.claudeCodeStatus(false, id).catch(() => null),
  );
  const [checking, setChecking] = createSignal(false);
  const checkAgain = async () => {
    setChecking(true);
    try {
      setCcInfo(await api.claudeCodeStatus(true, p().id));
      await refreshProviders(true);
    } catch (e) {
      toastError(e);
    } finally {
      setChecking(false);
    }
  };
  /** A sign-in that ends within a week can be renewed before it does. */
  const ending = () => (ccInfo()?.ends_at && p().authenticated && ccInfo()!.ends_at! - Date.now() < 7 * 86_400_000 ? ccInfo()!.ends_at! : 0);
  const isDefault = (m: ModelRef) => state.server?.default_model?.provider === m.provider && state.server?.default_model?.model === m.model;
  /** The model for new chats, when its server runs it with a window too small for Tessera: said on the card itself. */
  const flagged = () => p().models.find((m) => m.context_warning && isDefault({ provider: m.provider || p().id, model: m.id }));
  const authLabel = () => {
    const x = p();
    if (x.offline) return "Offline";
    if (!x.authenticated) return x.auth === "oauth" || cc() ? "Not signed in" : "Needs an API key";
    if (x.auth === "oauth") return x.account ? `Signed in as ${x.account}` : "Signed in";
    if (x.auth === "api_key") return "Key saved";
    return x.found ? "Found on your network" : "Ready";
  };
  /** Found by itself, it only waits here: connected (and tried once more) when somebody wants it. */
  const useFound = async () => {
    setChecking(true);
    try {
      const r = await connectProvider({ address: p().base_url });
      if (r.result !== "connected") toast({ level: "error", message: r.message });
    } catch (e) {
      toastError(e);
    } finally {
      setChecking(false);
    }
  };
  /** ChatGPT and Claude subscriptions: the user names each account. */
  const subscription = () => p().kind === "openai_codex" || cc();
  const rename = async () => {
    const name = (await promptDialog({ title: "Rename this account", label: "Name", value: accountShort(p()), placeholder: "Work", confirmLabel: "Rename" }))?.trim();
    if (!name) return;
    try {
      await api.renameProvider(p().id, name);
      await refreshProviders();
    } catch (e) {
      toastError(e, "Couldn't rename it");
    }
  };
  const remove = async () => {
    // Another Claude account's sign-in stays in its own Claude Code folder: Tessera never touches it.
    const fallback = state.server?.default_model?.provider === p().id;
    const rolesHere = (roles() || []).filter(r => r.resolved?.provider === p().id).map(r => PLAIN[r.name]?.title ?? r.label);
    const defaults = rolesHere.length ? ` Defaults using this service: ${rolesHere.join(", ")}.` : fallback ? " New chats use this service now. Pick a different default if needed." : "";
    const body = "Chats using its models will need another model." + defaults +
      (cc() ? " This doesn't sign out Claude Code." : "");
    if (!(await confirmDialog({ title: `Remove ${p().name}?`, body, confirmLabel: "Remove", danger: true }))) return;
    try {
      await api.removeProvider(p().id);
      void refreshProviders();
    } catch (e) {
      toastError(e);
    }
  };
  const logout = async () => {
    try {
      await api.logout(p().id);
      void refreshProviders();
    } catch (e) {
      toastError(e);
    }
  };
  /** The list shows the server's answer (what Auto means for the model comes from it). */
  const setSmall = async (m: ModelRef, mode: SmallMode, el: HTMLSelectElement, was: SmallMode) => {
    try {
      await api.setModelSmall(m.provider, m.model, mode);
      await refreshProviders();
    } catch (e) {
      el.value = was;
      toastError(e);
    }
  };
  return (
    <Card class="provider">
      <div class="provider-head">
        <div class="provider-info">
          <div class="provider-name">{p().name}</div>
          <span class={`auth-pill ${!p().authenticated || p().offline ? "no" : p().found ? "" : "ok"}`}>
            <span class="dot" />{authLabel()}
          </span>
        </div>
        <div class="provider-actions">
          <Show when={p().found && !p().offline}>
            <button type="button" class="btn" disabled={checking()} onClick={() => void useFound()}>
              <Show when={checking()}>
                <Spinner size={13} />
              </Show>
              Use
            </button>
          </Show>
          <Show when={officialAnthropic() && !p().authenticated && !p().offline}>
            <button type="button" class="btn btn-primary" aria-expanded={keyForm()} onClick={() => setKeyForm(!keyForm())}>Add API key</button>
          </Show>
          <Show when={(cc() || p().auth === "oauth") && (props.signing ? !signed() : !p().authenticated || (cc() && (ccInfo()?.api_key || ending())))}>
            <button type="button" class="btn" classList={{ "btn-primary": !props.signing && !p().authenticated }} aria-expanded={props.signing} onClick={() => props.onSign(!props.signing)}>
              {props.signing ? "Close" : "Sign in"}
            </button>
          </Show>
          <button type="button" class="btn btn-ghost provider-open" aria-expanded={open()} onClick={() => setOpen(!open())}>
            {plural(p().models.length, "model", "models")}<Unfold />
          </button>
        </div>
      </div>
      <Show when={p().offline}>
        <p class="setting-help provider-hint">Start the model server at {hostOf(p().base_url)}. Its last listed models are still saved here.</p>
      </Show>
      <Show when={cc() && !props.signing && (ccInfo()?.api_key || ending())}>
        <p class="setting-help provider-hint">
          {ending() ? `This sign-in ends ${whenIn(ending())}.` : "Uses an API key, billed by use."}
        </p>
      </Show>
      <Show when={props.signing}>
        <Show when={cc()} fallback={<ChatGptSignIn provider={p().id} onSigned={setSigned} onDone={() => props.onSign(false)} />}>
          <ClaudeSignIn
            provider={p().id}
            again={p().authenticated}
            onDone={(i) => {
              props.onSign(false);
              setCcInfo(i);
            }}
          />
        </Show>
      </Show>
      <Show when={!cc() && !p().offline && !p().authenticated && p().auth === "api_key"}>
        <p class="setting-help provider-hint">{officialAnthropic() ? "Add an Anthropic API key to use its models." : "Add this service’s API key in its connection settings on the Tessera server."}</p>
      </Show>
      <Show when={!open() && flagged()}>
        {(m) => (
          <p class="setting-help provider-hint ctx-warn" role="note">
            <strong>{m().name}:</strong> {m().context_warning}
          </p>
        )}
      </Show>
      <Show when={keyForm() && !p().authenticated}>
        <AnthropicForm provider={p()} onDone={() => setKeyForm(false)} />
      </Show>
      <Show when={open()}>
        <Show when={cc() && p().authenticated && !ccInfo()?.api_key}>
          <p class="setting-help provider-built-in">Tessera's notes, whiteboards, memory, notifications and other tools are built into its chats.</p>
        </Show>
        <Show when={p().base_url}>
          <p class="setting-help provider-address">
            {KIND_LABEL[p().kind]} · Address <span class="mono">{p().base_url}</span>
          </p>
        </Show>
        <ul class="model-list">
          <For each={p().models} fallback={<li class="muted small">No models found.</li>}>
            {(m) => {
              const ref = { provider: m.provider || p().id, model: m.id };
              const small = () => m.small_mode ?? "auto";
              return (
                <li>
                  <div class="model-li-main">
                    <span class="strong" classList={{ mono: m.name === m.id }}>{m.name}</span>
                    <span class="muted small">
                      <Show when={m.name !== m.id}><span class="mono">{m.id}</span></Show>
                      <Show when={(m.thinking ?? []).length}>{m.name !== m.id ? " · thinking" : "Thinking"}: {m.thinking.map((t) => shortLabel(t.label)).join(", ")}</Show>
                    </span>
                  </div>
                  <span class="model-caps">
                    {/* What the account's own catalog lists (OpenAI sign-ins and keys only). */}
                    <Show when={m.cyber_access_programs?.includes("daybreak_blue")}>
                      <span class="cap cap-daybreak" data-tip="Your account can turn Daybreak Blue on for this model, in a chat's options">
                        <Icon name="shield" size={13} />
                        <span>Daybreak</span>
                      </span>
                    </Show>
                    <Show when={m.vision}>
                      <span class="cap" data-tip="Understands images">
                        <Icon name="image" size={13} />
                      </span>
                    </Show>
                    <span class="ctx-badge" classList={{ warn: !!m.context_warning }} data-tip={m.facts ? `Context window · ${factSource(m.facts.sources.context_window)}` : "Context window"}>
                      {!m.facts || m.facts.sources.context_window ? fmtTokens(m.context_window) : "Unknown"}
                    </span>
                  </span>
                  <Show when={isDefault(ref)}>
                    <span class="badge badge-accent" data-tip="The model for new chats (change it above)">New chats</span>
                  </Show>
                  <Show when={!cc()}>
                    <div class="model-choices">
                      <label class="model-small">
                        <span class="model-small-name">Shorter instructions</span>
                        <select
                          class="input"
                          aria-label={`Shorter instructions for ${m.name}`}
                          value={small()}
                          onChange={(e) => void setSmall(ref, e.currentTarget.value as SmallMode, e.currentTarget, small())}
                        >
                          {/* What Auto means for this model is known only while it's the choice. */}
                          <option value="auto">{small() === "auto" ? `Auto (${m.small ? "on" : "off"})` : "Auto"}</option>
                          <option value="on">On</option>
                          <option value="off">Off</option>
                        </select>
                      </label>
                      <Show when={m.room}>
                        {(room) => (
                          <>
                            <Show when={room().set != null || ROOMS[0] < m.context_window}>
                              <SizeSelect
                                method="set_model_room"
                                provider={ref.provider}
                                model={m}
                                label="Room for the chat"
                                automatic={room().automatic}
                                set={room().set}
                                sizes={ROOMS.filter((n) => n < m.context_window * 0.95)}
                                all={room().set === 0 || room().automatic < m.context_window ? m.context_window : undefined}
                              />
                            </Show>
                            <Show when={room().reply}>
                              {(reply) => (
                                <SizeSelect
                                  method="set_model_reply"
                                  provider={ref.provider}
                                  model={m}
                                  label="Longest reply"
                                  automatic={reply().automatic}
                                  set={reply().set}
                                  sizes={REPLIES.filter((n) => n <= m.context_window / 2)}
                                />
                              )}
                            </Show>
                          </>
                        )}
                      </Show>
                    </div>
                  </Show>
                  <Show when={m.facts}>
                    {(f) => <details class="model-facts muted small">
                      <summary>Model facts<Unfold /></summary>
                      <p>Context window · {f().sources.context_window ? `${fmtTokens(m.context_window)} · ${factSource(f().sources.context_window)}` : "Unknown"}</p>
                      <p>Images · {f().sources.vision ? `${m.vision ? "Yes" : "No"} · ${factSource(f().sources.vision)}` : "Unknown"}</p>
                      <p>Fast mode · {f().sources.fast ? `${m.fast ? "Available" : "Not available"} · ${factSource(f().sources.fast)}` : "Unknown"}</p>
                      <p>Price · {f().price ? `$${f().price!.input} input / $${f().price!.output} output per million tokens · ${factSource(f().sources.price)}` : "Unknown"}</p>
                      <Show when={f().fast_price}>{(p) => <p>Fast price · ${p().input} in · ${p().output} out per million · {factSource(f().sources.fast_price)}</p>}</Show>
                      <PriceRow model={`${p().id}/${m.id}`} label={m.name} price={f().price ?? undefined} custom={f().sources.price?.source === "custom"} onSaved={() => void refreshProviders()} />
                    </details>}
                  </Show>
                  <Show when={m.context_warning}>
                    <p class="model-ctx-warn" role="note">
                      {m.context_warning}
                    </p>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
      <Show when={open()}>
        <Show when={p().auth === "oauth" && p().authenticated && !cc()}>
          <p class="setting-help provider-hint">Signing out keeps this account in the list, but its models won't work until you sign back in.</p>
        </Show>
        <div class="provider-more">
          <Show when={cc() && p().authenticated}>
            <button type="button" class="btn btn-ghost" disabled={checking()} onClick={() => void checkAgain()}>
              <Show when={checking()} fallback={<Icon name="refresh" size={14} />}>
                <Spinner size={13} />
              </Show>
              Check again
            </button>
          </Show>
          <Show when={subscription()}>
            <button type="button" class="btn btn-ghost" onClick={() => void rename()}>
              <Icon name="pencil" size={14} /> Rename
            </button>
          </Show>
          <Show when={p().auth === "oauth" && p().authenticated && !cc()}>
            <button type="button" class="btn btn-ghost" onClick={logout}>
              <Icon name="logOut" size={14} /> Sign out
            </button>
          </Show>
          <button type="button" class="btn btn-danger" onClick={remove}>
            <Icon name="trash" size={14} /> Remove
          </button>
        </div>
      </Show>
    </Card>
  );
}

// ── More than one subscription of a kind ─────────────────────────────────

/** Another ChatGPT or Claude account: just a name ("Work"); signing in comes next. */
function AccountForm(props: { kind: ProviderKind; onAdded: (p: ProviderInfo) => void; onCancel: () => void }) {
  const [name, setName] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const service = () => (props.kind === "openai_codex" ? "ChatGPT" : "Claude");
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!name().trim()) return;
    setBusy(true);
    setError(null);
    try {
      const p = await api.addAccount(props.kind, name().trim());
      await refreshProviders();
      props.onAdded(p);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card class="form-card account-form">
      <form class="stack" onSubmit={submit}>
        <label class="field">
          <span class="field-label">Name this {service()} account</span>
          <input class="input" value={name()} onInput={(e) => setName(e.currentTarget.value)} placeholder="Work" maxLength={40} autofocus />
          <span class="field-help">
            {props.kind === "openai_codex"
              ? "Next you sign in with that ChatGPT account. Each chat uses the account of the model you pick for it."
              : "Next you sign in to it once through Claude Code on your server. Each chat uses the account of the model you pick for it."}
          </span>
        </label>
        <Show when={error()}>
          <div class="form-error">{withCode(error()!)}</div>
        </Show>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={busy() || !name().trim()}>
            <Show when={busy()}>
              <Spinner size={14} />
            </Show>
            Add account
          </button>
        </div>
      </form>
    </Card>
  );
}

/** A server sentence with `commands` in backticks, shown as code. */
const withCode = (text: string) => text.split("`").map((part, i) => (i % 2 ? <code>{part}</code> : part));

/**
 * With two or more ChatGPT or Claude accounts: whether a chat whose account reached its usage limit goes on
 * with the same model on the next one (off unless turned on). Hidden on servers that can't.
 */
function AccountsRow() {
  const several = () => (["openai_codex", "claude_code"] as ProviderKind[]).some((k) => state.providers.filter((p) => p.kind === k).length > 1);
  const [settings, { mutate }] = createResource(
    () => several() || null,
    () => api.getAccounts().catch(() => null),
  );
  const signedIn = () => state.providers.filter(p => ["openai_codex", "claude_code"].includes(p.kind) && p.authenticated);
  const candidates = () => signedIn().filter(p => signedIn().some(other => p.id !== other.id && p.kind === other.kind && p.models.some(m => other.models.some(n => m.id === n.id))));
  const [saving, setSaving] = createSignal(false);
  const set = async (on: boolean) => {
    setSaving(true);
    try {
      mutate(await api.setAccounts(on));
    } catch (e) {
      toastError(e, "Couldn't change it");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Show when={several() && settings()}>
      {(s) => (
        <div class="accounts-row">
          <SwitchRow
            id="switch-accounts-at-limit"
            title="Switch accounts at a usage limit"
            help="The chat can continue on another account of the same service. This can send chat content from a work account to a personal one, or the other way around."
            details={`${candidates().length ? `Signed-in accounts with shared models: ${candidates().map(p => p.name).join(", ")}.` : "No signed-in accounts share a model right now."} The next account must offer the same model, be on a plan and have allowance left. It stays selected in that chat. Private chats and rooms don't switch.`}
            checked={s().continue_on_next}
            saving={saving()}
            onChange={(v) => void set(v)}
          />
        </div>
      )}
    </Show>
  );
}

function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32);
}

export function OpenAIForm(props: { onDone: () => void; local?: boolean }) {
  const [name, setName] = createSignal("");
  const [id, setId] = createSignal("");
  const [idTouched, setIdTouched] = createSignal(false);
  const [url, setUrl] = createSignal("");
  const [key, setKey] = createSignal("");
  const dirty = () => !!(name() + url() + key()).trim();
  holdUnsaved(dirty);
  const [showKey, setShowKey] = createSignal(false);
  const [discover, setDiscover] = createSignal(true);
  const [kind, setKind] = createSignal<ProviderKind>("openai_chat");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const effId = () => (idTouched() ? id() : slug(name()));

  const submit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    if (!url().trim()) return void setError("Type its address, like 192.168.1.20:11434.");
    setBusy(true);
    try {
      // Added only when an AI answers there; else the form keeps what was typed and says why. Without looking for models there is nothing to ask.
      const spec = { address: url(), key: key(), name: name(), id: effId(), kind: kind() };
      const r = discover() ? await connectProvider(spec) : await saveUnasked(spec);
      if (r.result !== "connected") return void setError(r.message);
      toast({ level: "success", message: `${r.provider?.name ?? name().trim()} added`, timeout: 2000 });
      props.onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card class="form-card">
      <form class="stack" onSubmit={submit}>
        <div class="field">
          <span class="field-label">Start from</span>
          <div class="preset-row">
            <For each={props.local === undefined ? PRESETS : PRESETS.filter(p => (p.hint === "On your server") === props.local)}>
              {(p) => (
                <button
                  type="button"
                  class="chip"
                  classList={{ active: url() === p.url }}
                  onClick={() => {
                    setName(p.name);
                    setIdTouched(false);
                    setUrl(p.url);
                    setKind(p.kind);
                  }}
                >
                  {p.name}
                  <span class="chip-note">{p.hint}</span>
                </button>
              )}
            </For>
          </div>
        </div>
        <div class="grid2">
          <label class="field">
            <span class="field-label">Name<span class="opt">optional</span></span>
            <input class="input" value={name()} onInput={(e) => setName(e.currentTarget.value)} placeholder="My desktop GPU" />
          </label>
          <label class="field">
            <span class="field-label">Address</span>
            <input class="input mono" value={url()} onInput={(e) => setUrl(e.currentTarget.value)} placeholder="192.168.1.20:11434" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck={false} />
            <span class="field-help">The address your Tessera server uses to reach the model. Localhost (127.0.0.1) means your Tessera server, not this device.</span>
          </label>
        </div>
        <label class="field">
          <span class="field-label">
            API key<span class="opt">if the service needs one</span>
          </span>
          <div class="secret">
            <input class="input mono" type={showKey() ? "text" : "password"} value={key()} onInput={(e) => setKey(e.currentTarget.value)} autocomplete="off" />
            <button type="button" class="icon-btn" aria-label={showKey() ? "Hide key" : "Show key"} onClick={() => setShowKey(!showKey())}>
              <Icon name={showKey() ? "eyeOff" : "eye"} size={16} />
            </button>
          </div>
          <span class="field-help">Stored on your server only; never sent back to this device.</span>
        </label>
        <Advanced label="Connection details">
          <div class="grid2">
            <label class="field">
              <span class="field-label">ID</span>
              <input
                class="input mono"
                value={effId()}
                onInput={(e) => {
                  setIdTouched(true);
                  setId(slug(e.currentTarget.value));
                }}
                placeholder="local"
              />
              <span class="field-help">Used in model names like id/model.</span>
            </label>
            <div class="field">
              <span class="field-label">API style</span>
              <Segmented
                label="API"
                value={kind()}
                onChange={setKind}
                options={[
                  { value: "openai_chat", label: "Chat Completions" },
                  { value: "openai_responses", label: "Responses" },
                ]}
              />
            </div>
          </div>
          <label class="inline-toggle">
            <Toggle checked={discover()} onChange={setDiscover} label="Discover models" />
            <span>
              Find models automatically (<code>/models</code>)
            </span>
          </label>
        </Advanced>
        <Show when={error()}>
          <div class="form-error">{error()}</div>
        </Show>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost" onClick={() => leaveForm(props.onDone, dirty)}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={busy()}>
            <Show when={busy()}>
              <Spinner size={14} />
            </Show>
            Add service
          </button>
        </div>
      </form>
    </Card>
  );
}

export function AnthropicForm(props: { onDone: () => void; provider?: ProviderInfo }) {
  const address = "https://api.anthropic.com";
  const existing = () => props.provider ?? state.providers.find((p) => p.kind === "anthropic" && p.base_url.replace(/\/+$/, "") === address);
  const [key, setKey] = createSignal("");
  const dirty = () => !!key().trim();
  holdUnsaved(dirty);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!key().trim()) return;
    setBusy(true);
    setError(null);
    try {
      const ex = existing();
      let id = ex?.id ?? "anthropic";
      for (let n = 2; !ex && state.providers.some((p) => p.id === id); n++) id = `anthropic-${n}`;
      await api.saveProvider({
        id,
        name: ex?.name ?? "Anthropic",
        kind: "anthropic",
        base_url: address,
        api_key: key().trim(),
        discover: true,
        models: ex?.models ?? [],
      });
      await refreshProviders();
      toast({ level: "success", message: "Anthropic key saved", timeout: 2000 });
      props.onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card class="form-card">
      <form class="stack" onSubmit={submit}>
        <label class="field">
          <span class="field-label">Anthropic API key</span>
          <input class="input mono" type="password" value={key()} onInput={(e) => setKey(e.currentTarget.value)} placeholder="sk-ant-…" autocomplete="off" autofocus />
          <span class="field-help">Stored on your server only; never sent back to this device.</span>
        </label>
        <Show when={error()}>
          <div class="form-error">{error()}</div>
        </Show>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost" onClick={() => leaveForm(props.onDone, dirty)}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={busy() || !key().trim()}>
            Save key
          </button>
        </div>
      </form>
    </Card>
  );
}
