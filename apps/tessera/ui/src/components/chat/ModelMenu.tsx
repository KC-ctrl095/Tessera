import { For, Show, createMemo, createSignal, onMount, type JSX } from "solid-js";
import type { ModelInfo } from "../../proto/ModelInfo";
import type { ProviderInfo } from "../../proto/ProviderInfo";
import type { ModelRef } from "../../proto/ModelRef";
import { prefs, setPrefs } from "../../lib/prefs";
import { api, modelsRefreshing, reloadModels, state } from "../../lib/store";
import { factSource, inUse } from "../../lib/model-facts";
import { chipLabel, genericThinking } from "../../lib/thinking";
import { openSettings, openSetup, setSettingsTab } from "../../lib/ui";
import { fmtTokens, plural, touchUi } from "../../lib/util";
import { Icon, Spinner } from "../icons";
import { offlineText, type ThinkingControl } from "./Pickers";
import "../../styles/ux-model.css";

/** A provider with more models than this starts folded (unless it holds the chat's model): OpenRouter lists hundreds. */
const LONG_GROUP = 16;

function ThinkingRow(props: { think: ThinkingControl; scope?: "remembered" | "draft" | "chat" }) {
  const note = () => props.scope === "chat" ? "" : props.scope === "draft"
    ? "Once sent, this can also set the starting level for new chats on this model."
    : "Also the starting level for new chats on this model.";
  return (
    <section class="menu-think" aria-label="Thinking effort">
      <Show when={note()}><span class="model-effort-note sr-only">{note()}</span></Show>
      <div class="think-name" aria-hidden="true">Thinking</div>
      <div class="think-chips" role="radiogroup" aria-label="Thinking">
        <For each={props.think.options}>{(o) => (
          <button type="button" role="radio" class="think-chip" aria-checked={props.think.level === o.level}
            classList={{ on: props.think.level === o.level }}
            title={[o.hint || genericThinking(o.level).hint, props.think.fallback === o.level ? "Model default" : "", note()].filter(Boolean).join(" · ")}
            onClick={() => props.think.onSelect(o.level)}>{chipLabel(o)}</button>
        )}</For>
      </div>
    </section>
  );
}

/**
 * Model list grouped by provider, with search; a provider folds away (and
 * stays folded). `thinking` adds the chat's thinking level on top, `before`
 * goes above the list (e.g. "Same as …").
 */
export function ModelMenu(props: {
  current: ModelRef | null;
  onSelect: (m: ModelRef) => void;
  onClose: () => void;
  before?: JSX.Element;
  manage?: boolean;
  thinking?: ThinkingControl;
  fast?: boolean;
  onFast?: (on: boolean) => void;
  /** Start on the thinking level instead of the list. */
  focusThinking?: boolean;
  /**
   * Models of a server that isn't answering can be chosen (a setting, not a
   * turn). Otherwise they show why they can't be picked right now.
   */
  allowOffline?: boolean;
  /** Only this provider's models (one just connected: the others can't answer yet). */
  only?: string;
  scope?: string;
  effortScope?: "remembered" | "draft" | "chat";
}) {
  const [q, setQ] = createSignal("");
  const [details, setDetails] = createSignal<ModelInfo | null>(null);
  const [refreshFailed, setRefreshFailed] = createSignal(false);
  const refresh = async (force = false) => setRefreshFailed(!(await reloadModels(force)));
  let root!: HTMLDivElement;
  let input: HTMLInputElement | undefined;
  const searching = () => q().trim().length > 0;
  const groups = createMemo(() => {
    const needle = q().trim().toLowerCase();
    return state.providers
      .filter((p) => props.only ? p.id === props.only : inUse(p))
      .map((p) => ({
        p,
        models: p.models.filter(
          (m) => !needle || m.name.toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle) || p.name.toLowerCase().includes(needle),
        ),
        // The chat's own model lives here: a marker when this group is folded.
        holds: p.id === props.current?.provider && p.models.some((m) => m.id === props.current?.model),
      }))
      // A server that is off stays in sight even when it never listed a model.
      .filter((g) => g.models.length || (!needle && (!g.p.authenticated || g.p.offline)));
  });
  /** Folded by choice; without one, only long lists that don't hold the chat's model. A search opens everything it finds. */
  const folded = (g: { p: { id: string; models: unknown[] }; holds: boolean }) => !searching() && (prefs.modelGroups[g.p.id] ?? (g.p.models.length > LONG_GROUP && !g.holds));
  const selected = (p: ProviderInfo, m: ModelInfo) => props.current?.provider === p.id && props.current?.model === m.id;
  const costHint = () => state.providers.find(p => p.id === props.current?.provider)?.kind === "claude_code"
    ? "Uses Claude credits outside your plan." : "Fast mode may use more credits.";
  // A server that was off may be back: asking for the list makes the server
  // look again, and it tells every device when one answers (the list
  // updates while open). Nothing here changes until then.
  onMount(() => {
    void refresh();
    if (state.providers.some((p) => p.offline)) void api.listProviders(false).catch(() => {});
  });
  onMount(() => requestAnimationFrame(() => {
    if (!root.isConnected) return;
    const picked = root.querySelector<HTMLButtonElement>(".model-item.selected");
    picked?.scrollIntoView({ block: "nearest" });
    const focus = props.focusThinking && props.thinking
      ? root.querySelector<HTMLButtonElement>(".think-chip.on") ?? root.querySelector<HTMLButtonElement>(".think-chip")
      : !touchUi() ? input : picked;
    focus?.focus({ preventScroll: true });
  }));
  const onKey = (e: KeyboardEvent) => {
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || (e.target instanceof Element && e.target.closest(".think-chips"))) return;
    e.preventDefault();
    const list = Array.from(root.querySelectorAll<HTMLButtonElement>(".model-group-toggle, .model-item:not(:disabled)"));
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "ArrowDown" ? (i + 1) % list.length : i <= 0 ? list.length - 1 : i - 1;
    list[next]?.focus();
  };

  const manage = () => {
    props.onClose();
    openSettings({ tab: "models", id: "model-accounts" });
  };
  const row = (p: ProviderInfo, m: ModelInfo) => (
    <div class="model-option">
      <button type="button" class="menu-item model-item"
        classList={{ selected: selected(p, m), offline: !!p.offline }}
        disabled={!p.authenticated || (!!p.offline && !props.allowOffline) || !!m.facts?.retired}
        role="menuitemradio" aria-checked={selected(p, m)}
        title={p.offline ? offlineText(p.base_url) : undefined}
        onClick={() => { props.onSelect({ provider: p.id, model: m.id }); props.onClose(); }}>
        <span class="menu-text">
          <span class="menu-label">{m.name}</span>
          <span class="menu-desc" classList={{ "model-offline": !!p.offline }}>
            {/* (Not signed in is said once, by the button over them.) */}
            {p.offline ? offlineText(p.base_url) : p.authenticated && m.facts?.retired ? "No longer listed" : ""}
          </span>
        </span>
        {/* The tick first: the bolts of every row then stand in one column. */}
        <Show when={selected(p, m)}><Icon name="check" size={15} class="menu-check" /></Show>
        <Show when={m.fast}><Icon name="fast" size={13} aria-label="Fast mode available" /></Show>
      </button>
        <button type="button" class="model-fact-toggle icon-btn" aria-label={`Details: ${m.name}`} aria-expanded={details() === m} onClick={() => setDetails(details() === m ? null : m)}>
          <Icon name="info" size={15} />
        </button>
        <Show when={details() === m}>
          <div class="model-menu-facts menu-desc">
            <div>Model ID · {m.id}</div>
            <div>Context window · {m.facts?.sources.context_window ? `${fmtTokens(m.context_window)} · ${factSource(m.facts.sources.context_window)}` : m.facts ? "Unknown" : fmtTokens(m.context_window)}</div>
            <div>Price · {m.facts?.price ? `$${m.facts.price.input} input / $${m.facts.price.output} output per million tokens · ${factSource(m.facts.sources.price)}` : "Unknown"}</div>
            <Show when={m.fast}><div>Fast mode · {factSource(m.facts?.sources.fast)}. Using it can cost extra.</div></Show>
            <Show when={m.facts?.fast_price}>{r => <div>Fast price · ${r().input} input / ${r().output} output per million tokens · {factSource(m.facts?.sources.fast_price)}</div>}</Show>
            <Show when={m.facts?.sources.vision}><div>Images · {m.vision ? "Yes" : "No"} · {factSource(m.facts?.sources.vision)}</div></Show>
          </div>
        </Show>
    </div>
  );

  return (
    <div class="model-menu ux-model-menu" ref={root} onKeyDown={onKey}>
      <div class="model-menu-scope" classList={{ "sr-only": !props.scope }}>{props.scope ?? "This chat"}</div>
      <Show when={props.thinking?.options.length || props.fast !== undefined}>
        <div class="model-controls">
          <Show when={props.thinking?.options.length}>
            <ThinkingRow think={props.thinking!} scope={props.effortScope} />
          </Show>
          <Show when={props.fast !== undefined}>
            <button type="button" class="model-fast" role="switch" aria-label="Fast mode" aria-checked={props.fast}
              title={costHint()} onClick={() => props.onFast?.(!props.fast)}>
              <Icon name="fast" size={14} /><span class="model-fast-label">Fast</span>
              <span class="toggle" aria-hidden="true"><span class="toggle-knob" /></span>
            </button>
          </Show>
        </div>
        <Show when={props.fast}><div class="model-cost">{costHint()}</div></Show>
      </Show>
        <div class="menu-search">
          <Icon name="search" size={15} />
          <input
            ref={input}
            placeholder="Search models"
            value={q()}
            onInput={(e) => setQ(e.currentTarget.value)}
            aria-label="Search models"
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.isComposing && searching()) root.querySelector<HTMLButtonElement>(".model-item:not(:disabled)")?.click();
            }}
          />
        </div>
      <div class="model-groups">
        <Show when={!searching() && state.providersLoaded && props.current && !groups().some(g => g.holds)}>
          <p class="menu-empty">The current model isn't in the list from its service.</p>
        </Show>
        <Show when={!searching()}>{props.before}</Show>
        <Show when={!state.providersLoaded}>
          <div class="menu-empty">Loading models…</div>
        </Show>
        <Show when={state.providersLoaded && !q() && !state.providers.some((p) => p.authenticated && p.models.length)}>
          <div class="menu-empty">
            <button type="button" class="btn btn-primary" onClick={() => { props.onClose(); setSettingsTab(null); openSetup(); }}>Connect an AI</button>
          </div>
        </Show>
        <Show when={state.providersLoaded && q() && !groups().length}>
          <div class="menu-empty">No matching models</div>
        </Show>
        <For each={groups()}>
          {(g) => (
            <div class="model-group">
              <div class="menu-heading model-group-head">
                <button
                  type="button"
                  class="model-group-toggle"
                  aria-expanded={!folded(g)}
                  aria-label={`${g.p.name}, ${plural(g.models.length, "model", "models")}`}
                  onClick={() => {
                    const close = !folded(g);
                    if (searching()) setQ("");
                    setPrefs("modelGroups", g.p.id, close);
                  }}
                >
                  <Icon name="chevronDown" size={12} class="grp-chev" />
                  <span class="model-group-name">{g.p.name}</span>
                  <Show when={folded(g) && g.models.length > 0}>
                    <span class="model-group-count">{g.models.length}</span>
                  </Show>
                  <Show when={folded(g) && g.holds}>
                    <i class="model-group-dot" data-tip="Your model is in here" aria-label="Holds the current model" />
                  </Show>
                  <Show when={g.p.offline}>
                    <span class="model-group-off" data-tip={offlineText(g.p.base_url)}>
                      Offline
                    </span>
                  </Show>
                </button>
                <Show when={!g.p.authenticated}>
                  <button
                    type="button"
                    class="link-btn"
                    onClick={() => {
                      manage();
                    }}
                  >
                    {g.p.auth === "oauth" ? "Sign in" : "Add API key"}
                  </button>
                </Show>
              </div>
              <Show when={!folded(g)}>
                <Show when={g.p.offline && !g.models.length}>
                  <div class="model-offline-empty">{offlineText(g.p.base_url)}</div>
                </Show>
                <For each={g.models}>{(m) => row(g.p, m)}</For>
              </Show>
            </div>
          )}
        </For>
      </div>
      <Show when={refreshFailed()}><p class="menu-empty" role="status">Could not refresh models. Try again.</p></Show>
      <div class="menu-foot">
        <Show when={props.manage !== false}>
          <button type="button" class="menu-item" onClick={manage}>
            <Icon name="gear" size={15} /><span class="menu-label">Models &amp; accounts…</span>
          </button>
        </Show>
        <button type="button" class="menu-item model-refresh" disabled={modelsRefreshing()} onClick={() => void refresh(true)}
          aria-label="Refresh models" data-tip="Refresh models">
          <Show when={modelsRefreshing()} fallback={<Icon name="refresh" size={15} />}><Spinner size={15} /></Show>
        </button>
      </div>
    </div>
  );
}

