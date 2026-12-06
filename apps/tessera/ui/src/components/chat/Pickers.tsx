import { Show, type ComponentProps } from "solid-js";
import { onDemand } from "../../lib/onDemand";
import { PartError } from "../PartError";
import type { ThinkingLevel } from "../../proto/ThinkingLevel";
import type { ThinkingOption } from "../../proto/ThinkingOption";

/**
 * What a model server of the user's own that isn't answering is marked with:
 * "Offline — 192.168.1.20:8080 isn't answering".
 */
export function offlineText(baseUrl: string): string {
  let place = baseUrl;
  try {
    const u = new URL(baseUrl);
    place = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname) ? "" : u.host;
  } catch {
    // Not a URL: name it as it is.
  }
  return place ? `Offline — ${place} isn't answering` : "Offline — the server on this computer isn't answering";
}

/** The chat's thinking level, offered at the top of the model menu. */
export interface ThinkingControl {
  level: ThinkingLevel;
  options: ThinkingOption[];
  /** The model's own default (its hint says so). */
  fallback?: ThinkingLevel;
  onSelect: (level: ThinkingLevel) => void;
}

// Keep the selectable catalog off the startup path until a picker opens.
const modelMenuPart = onDemand(() => import("./ModelMenu"), "ModelMenu");
export function ModelMenu(props: ComponentProps<typeof import("./ModelMenu").ModelMenu>) {
  if (!modelMenuPart.get() && !modelMenuPart.error()) void modelMenuPart.load();
  return <Show when={modelMenuPart.get()} fallback={<div class="model-menu"><div class="menu-empty" role="status">
    <Show when={modelMenuPart.error()} fallback="Loading models…"><PartError error={modelMenuPart.error()} retry={modelMenuPart.retry} /></Show>
  </div></div>}>{m => { const View = m().ModelMenu; return <View {...props} />; }}</Show>;
}

/** Thin ring showing context usage (tokens / window). */
export function ContextRing(props: { tokens: number; window: number; size?: number }) {
  const pct = () => (props.window > 0 ? Math.min(1, props.tokens / props.window) : 0);
  const r = 6.5;
  const c = 2 * Math.PI * r;
  const level = () => (pct() > 0.9 ? "crit" : pct() > 0.7 ? "warn" : "ok");
  return (
    <svg class={`ctx-ring ctx-${level()}`} viewBox="0 0 18 18" width={props.size ?? 18} height={props.size ?? 18} aria-hidden="true">
      <circle cx="9" cy="9" r={r} fill="none" stroke="currentColor" stroke-opacity="0.2" stroke-width="2.4" />
      <circle
        class="ctx-ring-val"
        cx="9"
        cy="9"
        r={r}
        fill="none"
        stroke-width="2.4"
        stroke-linecap="round"
        stroke-dasharray={`${Math.max(0.001, pct() * c)} ${c}`}
        transform="rotate(-90 9 9)"
      />
    </svg>
  );
}
