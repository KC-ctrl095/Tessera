import type { FactOrigin } from "../proto/FactOrigin";
import type { ProviderInfo } from "../proto/ProviderInfo";
import { state } from "./store";
import { whenIn } from "./when";

/** Every server knows of ChatGPT from the start: that is nobody's account until somebody signs in, or a chat of
 *  theirs uses it. Until then it stands under Connect, never in a list as one that lost its sign-in. */
export const inUse = (p: ProviderInfo) => p.id !== "openai-codex" || p.authenticated || Object.values(state.sessions).some((x) => x.info.model?.provider === p.id);

export function factSource(origin: FactOrigin | undefined): string {
  if (!origin) return "Unknown";
  const label = { custom: "Set by you", provider: "From the provider", catalog: "From the public price list", builtin: "Built-in estimate" }[origin.source];
  const checked = origin.checked_at == null ? "" : `, checked ${whenIn(origin.checked_at)}`;
  return `${label}${checked}${origin.stale ? " (last known)" : ""}`;
}
