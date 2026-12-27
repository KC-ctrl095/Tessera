// Connecting an AI by its address, its key or both: the server tries it first and keeps
// only what answers. Used by the first run (components/Setup.tsx) and Settings → Models.
import type { ProviderConnect } from "../proto/ProviderConnect";
import type { ProviderInfo } from "../proto/ProviderInfo";
import type { ProviderKind } from "../proto/ProviderKind";
import type { ProviderSpec } from "../proto/ProviderSpec";
import { api, call, refreshProviders, setState, state } from "./store";

export interface Place {
  /** As it was typed: the server completes it ("192.168.1.20:11434", a computer's name, a whole address). */
  address: string;
  key?: string;
  /** Left out, the server finds out what answers there and what to call it. */
  name?: string;
  id?: string;
  kind?: ProviderKind;
}

/** The services that go by a key alone. */
export const KEY_SERVICES: { id: string; name: string; address: string; kind: ProviderKind; keys: string; sign: RegExp }[] = [
  { id: "openrouter", name: "OpenRouter", address: "https://openrouter.ai/api/v1", kind: "openai_chat", keys: "https://openrouter.ai/settings/keys", sign: /^sk-or-/ },
  { id: "openai", name: "OpenAI", address: "https://api.openai.com/v1", kind: "openai_responses", keys: "https://platform.openai.com/api-keys", sign: /^sk-(proj|svcacct|admin)-/ },
  { id: "anthropic", name: "Anthropic", address: "https://api.anthropic.com", kind: "anthropic", keys: "https://console.anthropic.com/settings/keys", sign: /^sk-ant-/ },
];

/** An older server can't try an address: it is added, asked for its models, and taken out again when it has none. */
async function addAndLook(spec: ProviderSpec): Promise<ProviderConnect> {
  const typed = spec.base_url;
  const own = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[|[\w-]+(\.local)?(:\d+)?(\/|$))/i.test(typed);
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(typed) ? typed : `${own ? "http" : "https"}://${typed}`);
  } catch {
    throw new Error("Type an address like 192.168.1.20:11434.");
  }
  const base = (url.origin + url.pathname).replace(/\/+$/, "");
  const base_url = spec.kind !== "anthropic" && url.pathname === "/" ? `${base}/v1` : base;
  const known = KEY_SERVICES.find((s) => new URL(s.address).host === url.host);
  const stem = spec.id || known?.id || url.host.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const before = state.providers.find((p) => p.base_url.replace(/\/+$/, "") === base_url);
  let id = before?.id ?? stem;
  for (let n = 2; !before && state.providers.some((p) => p.id === id); n++) id = `${stem}-${n}`;
  await api.saveProvider({ ...spec, id, name: spec.name || before?.name || known?.name || url.host, kind: known?.kind ?? spec.kind, base_url });
  await refreshProviders(true);
  const provider = state.providers.find((p) => p.id === id);
  if (provider?.models.length) return { result: "connected", message: "", provider, model: provider.models[0].id };
  if (!before) await api.removeProvider(id).catch(() => null);
  return spec.api_key ? { result: "key_refused", message: "That key was not accepted." } : { result: "silent", message: "Nothing answers at that address." };
}

const specOf = (p: Place): ProviderSpec => ({
  id: p.id ?? "",
  name: p.name?.trim() ?? "",
  kind: p.kind ?? "openai_chat",
  base_url: p.address.trim(),
  ...(p.key?.trim() ? { api_key: p.key.trim() } : {}),
  discover: true,
  models: [],
});

/** Kept as it was typed, for a service that has no list of models to ask for. */
export async function saveUnasked(p: Place): Promise<ProviderConnect> {
  const spec = specOf(p);
  if (!spec.id || !/^https?:\/\//.test(spec.base_url)) return { result: "silent", message: "Without looking for models it needs a name and its whole address, with http:// or https://." };
  await api.saveProvider({ ...spec, base_url: spec.base_url.replace(/\/+$/, ""), discover: false });
  await refreshProviders();
  return { result: "connected", message: "", provider: state.providers.find((x) => x.id === spec.id) };
}

/** Try it, and keep it when an AI answers: what came of it, in the server's words. */
export async function connectProvider(p: Place): Promise<ProviderConnect> {
  const spec = specOf(p);
  let r: ProviderConnect;
  try {
    r = await call<ProviderConnect>({ method: "connect_provider", params: { spec } });
  } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err.code !== "bad_request" || !/unknown variant|unknown method|invalid request/i.test(err.message ?? String(e))) throw e;
    r = await addAndLook(spec);
  }
  if (r.result === "connected") {
    // The first one connected is what new chats use: the server settled it just now.
    if (r.provider && r.model && state.server && !state.server.default_model) setState("server", "default_model", { provider: r.provider.id, model: r.model });
    await refreshProviders();
  }
  return r;
}

/** The model to start a service with: the one that answers at once, or the service's own choice of one for each question. */
export const startModel = (p: ProviderInfo, model?: string) =>
  p.models.find((m) => m.id === model) ?? p.models.find((m) => m.id === "openrouter/auto") ?? p.models[0];
