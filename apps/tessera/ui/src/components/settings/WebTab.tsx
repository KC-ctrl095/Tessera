// Settings → Web & voice: search, the shared browser, and speech.
import { For, Show, createEffect, createMemo, createResource, createSignal, on } from "solid-js";
import { createStore } from "solid-js/store";
import type { WebSearchInfo } from "../../proto/WebSearchInfo";
import { api, call } from "../../lib/store";
import { confirmDialog, errorMessage, toast, toastError } from "../../lib/ui";
import { holdUnsaved } from "../../lib/unsaved";
import { plural } from "../../lib/util";
import { humanBytes } from "../../lib/images";
import { Icon, Spinner } from "../icons";
import { Segmented } from "../controls";
import { Advanced, Card, LoadingBlock, Row, Scope, SwitchRow, pageWaitsFor } from "./kit";
import { HeaderEditor, headerMap, type HeaderRow } from "./headers";
import { VoiceTab } from "./VoiceTab";
import "../../styles/ux-media.css";

/**
 * What the server says about its browser. Coded against `get_browser` /
 * `set_browser { headless }`; hidden while the server doesn't have them.
 */
interface BrowserInfo {
  /** Web views may run in a browser on this server (absent: yes). */
  enabled?: boolean;
  /** This server's memory (bytes) when it is small: its own browser is off unless turned on. */
  low_memory?: number | null;
  /** A Chromium-family browser was found. */
  found: boolean;
  /** Its name, e.g. "Chromium". */
  name?: string | null;
  /** Running now (it stops itself after a while with nothing to do). */
  running?: boolean;
  /** No window on the server's desktop. */
  headless: boolean;
  /** Open tabs (web views and the agent's). */
  tabs?: number;
  /** How sharp pictures are while pages move. */
  quality?: BrowserQuality;
  /** Exact private site origins shared by all chats. */
  private_sites?: string[];
  /** Sharp frames a second the server draws (measured; 60 = fast). */
  speed?: number | null;
}
type BrowserQuality = "auto" | "sharp" | "smooth";
const QUALITY_HELP: Record<BrowserQuality, string> = {
  auto: "As sharp as this server can draw smoothly.",
  sharp: "Always sharp. Scrolling may stutter on a slow server.",
  smooth: "Normal resolution while a page moves, sharp once it stops.",
};

export function BrowserCard() {
  const [info, { mutate }] = createResource(async () => {
    try {
      return await call<BrowserInfo>({ method: "get_browser" } as never);
    } catch {
      // An older server: no browser settings to show.
      return null;
    }
  });
  pageWaitsFor(() => info.loading);
  const [busy, setBusy] = createSignal<"enabled" | "headless" | "other" | null>(null);
  const [privateSites, setPrivateSites] = createSignal("");
  const savedSites = createMemo(() => (info()?.private_sites ?? []).join("\n"));
  createEffect(() => setPrivateSites(savedSites()));
  const set = async (params: { enabled?: boolean; headless?: boolean; quality?: BrowserQuality; private_sites?: string[] }) => {
    setBusy(params.enabled !== undefined ? "enabled" : params.headless !== undefined ? "headless" : "other");
    try {
      mutate(await call<BrowserInfo>({ method: "set_browser", params } as never));
    } catch (e) {
      toastError(e, "Couldn't change the browser");
    } finally {
      setBusy(null);
    }
  };
  const saveSites = async () => {
    const sites = [...new Set(privateSites().split("\n").map((s) => s.trim()).filter(Boolean))];
    const adding = sites.some((s) => !info()?.private_sites?.includes(s));
    if (adding && !await confirmDialog({ title: "Skip prompts for these sites in all chats?",
      body: "Agents in any chat can open the added private sites without a private-address prompt.", confirmLabel: "Save sites" })) return;
    await set({ private_sites: sites });
  };
  /** The server draws pages slowly (typical of virtual machines without a fast CPU). */
  const slow = (b: BrowserInfo) => b.speed != null && b.speed < 30;
  const stateLine = (b: BrowserInfo) =>
    b.enabled === false
      ? `Off. ${b.low_memory ? `This server has ${humanBytes(b.low_memory)} of memory, and a browser takes a good part of it. ` : ""}They can still open on your computers that run Tessera.`
      : !b.found ? "No browser found. Install Chromium, Chrome, Brave or Edge on this server."
      : b.running ? `Running${b.tabs ? ` · ${plural(b.tabs, "tab", "tabs")}` : ""}` : "Starts when needed";
  return (
    <Show when={info()}>
      {(b) => (
        <>
          <Scope label="Web views" />
          <Card class="media-browser">
            <SwitchRow id="server-web-browser" title="Run web views on this server?" checked={b().enabled !== false}
              help={<span classList={{ "warn-text": b().enabled !== false && !b().found }}>{stateLine(b())}</span>}
              details={<p>Off stops new web views from opening here. They can also open on one of your computers that runs Tessera.
                <Show when={b().found && b().name}>{" "}This server uses {b().name}. To choose a different one, set <code>path</code> under <code>[browser]</code> in the server settings.</Show></p>}
              disabled={!!busy()} saving={busy() === "enabled"} onChange={(enabled) => void set({ enabled })} />
            <Row id="browser-private-sites" col title="Skip prompts for these private sites in all chats"
              help="One address per line."
              details={<p>Agents open these without asking first. Give the exact address with its port, without a page path. Public pages still can't send background requests to them.</p>}>
              <textarea class="input" aria-label="Allowed private sites" rows={3} value={privateSites()} placeholder="Address of a site on your network" disabled={!!busy()} onInput={(e) => setPrivateSites(e.currentTarget.value)} />
              <button type="button" class="btn" disabled={!!busy() || privateSites() === savedSites()} onClick={() => void saveSites()}>Save sites</button>
            </Row>
          </Card>
          <Show when={b().enabled !== false && b().found}>
            <Advanced label="More about web views" openFor={["browser-picture", "browser-window"]}>
              <Card class="media-browser">
              <Show when={b().headless && b().quality}>
                <Row id="browser-picture"
                  title="Picture while pages move"
                  help={
                    <>
                      {QUALITY_HELP[b().quality!]}
                      <Show when={slow(b())}>
                        <span class="webview-slow">
                          {" "}
                          This server draws web pages slowly (about {Math.max(1, Math.round(b().speed!))} sharp frames a second), so Auto keeps them smooth here.
                        </span>
                      </Show>
                    </>
                  }
                >
                  <Segmented<BrowserQuality>
                    label="Picture while pages move"
                    value={b().quality!}
                    onChange={(q) => { if (!busy()) void set({ quality: q }); }}
                    options={[
                      { value: "auto", label: "Auto" },
                      { value: "sharp", label: "Sharp" },
                      { value: "smooth", label: "Smooth" },
                    ]}
                  />
                </Row>
              </Show>
              <SwitchRow id="browser-window" title="Show the browser window on the server?"
                help="Anyone at the server's screen could see it."
                checked={!b().headless} disabled={!!busy()} saving={busy() === "headless"} onChange={(show) => void set({ headless: !show })} />
              </Card>
            </Advanced>
          </Show>
        </>
      )}
    </Show>
  );
}
const SEARCH_NAMES: Record<string, string> = { searxng: "Your SearXNG", brave: "Brave Search", tavily: "Tavily", duckduckgo: "DuckDuckGo" };
export function WebSearchTab() {
  const [info, { mutate }] = createResource(() => api.getWebSearch());
  pageWaitsFor(() => info.loading);
  const [search, setSearch] = createSignal("auto");
  const [url, setUrl] = createSignal("");
  const [rows, setRows] = createStore<HeaderRow[]>([]);
  const [replacing, setReplacing] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const reset = (i: WebSearchInfo) => {
    setSearch(i.search);
    setUrl(i.searxng_url ?? "");
    setReplacing(false);
    setRows([]);
  };
  createEffect(on(info, (i, previous) => { if (i && !previous) reset(i); }));
  /** Your own SearXNG has something to save: its address, or its headers. */
  const dirty = () => {
    const i = info();
    return !!i && search() === "searxng" && (search() !== i.search || url().trim() !== (i.searxng_url ?? "") || replacing());
  };
  holdUnsaved(dirty);
  /** The services that can be asked, in the server's own order (an older server doesn't say it: its default one). */
  const ready = () => info()!.order ?? ["searxng", "brave", "tavily", "duckduckgo"].filter((p) => (p === "searxng" ? info()!.searxng_url : p === "duckduckgo" || info()!.keys?.includes(p)));
  const next = () => ready().filter((p) => p !== info()!.search).slice(info()!.search === "auto" ? 1 : 0).map((p) => SEARCH_NAMES[p] ?? p);
  const choices = () => [
    { value: "auto", icon: "sliders" as const, label: `Automatic (${SEARCH_NAMES[ready()[0]] ?? ready()[0]})`, desc: "Your own services first, DuckDuckGo last." },
    { value: "duckduckgo", icon: "globe" as const, label: "DuckDuckGo", desc: "No account needed." },
    { value: "searxng", icon: "server" as const, label: "Your SearXNG", desc: "At the address you enter." },
    // Chosen in the server's settings file: shown while it counts.
    ...(["brave", "tavily"].includes(info()!.search) ? [{ value: info()!.search, icon: "key" as const, label: SEARCH_NAMES[info()!.search], desc: "With your key." }] : []),
  ];
  const save = async (to: string) => {
    setError(null);
    let headers: Record<string, string> | undefined;
    if (to === "searxng" && !/^https?:\/\/[^\s]+$/i.test(url().trim())) return setError("Enter the address of your SearXNG, like https://search.example.com");
    if (to === "searxng" && replacing()) {
      const m = headerMap(rows);
      if (typeof m === "string") return setError(m);
      headers = m;
    }
    setBusy(true);
    try {
      // The address stays known when another service comes first: it is still asked after that one.
      const saved = await api.saveWebSearch(to, to === "searxng" ? url().trim() : info()!.searxng_url, headers);
      mutate(saved);
      reset(saved);
      toast({ level: "success", message: "Web search saved", timeout: 1800 });
    } catch (e) {
      setError(errorMessage(e));
      if (to !== "searxng") setSearch(info()!.search);
    } finally {
      setBusy(false);
    }
  };
  /** Counts at once; only a SearXNG nobody gave an address for waits for it. */
  const choose = (to: string) => {
    if (busy() || to === search()) return;
    setSearch(to);
    setError(null);
    if (to !== info()!.search && (to !== "searxng" || info()!.searxng_url)) void save(to);
  };
  return (
    <Show when={info()} fallback={<LoadingBlock error={info.error} />}>
      <Scope label="Web search" />
      <Card class="media-search">
        <Row id="web-search-first" title="Which search service should Tessera try first?" col
          help={next().length ? `If it fails or finds nothing: ${next().join(", then ")}.` : undefined}
          details={<p>Searches from private chats go there too. A service that limited searches lately is asked later. A SearXNG may pass the search on to others.</p>}>
          <div class="perm-grid wide search-choice" role="radiogroup" aria-label="Search service">
            <For each={choices().map((c) => c.value)}>
              {(value) => {
                const c = () => choices().find((c) => c.value === value)!;
                return (
                  <button type="button" role="radio" class="perm-card" disabled={busy()} aria-checked={search() === value} classList={{ on: search() === value }} onClick={() => choose(value)}>
                    <span class="perm-top">
                      <Icon name={c().icon} size={15} />
                      <span class="perm-label">{c().label}</span>
                      <Show when={search() === value}><Icon name="check" size={13} class="perm-check" /></Show>
                    </span>
                    <span class="perm-desc">{c().desc}</span>
                  </button>
                );
              }}
            </For>
          </div>
        </Row>
        <Show when={search() === "searxng"}>
          <form class="stack tight search-own" onSubmit={(e) => { e.preventDefault(); if (dirty() && !busy()) void save("searxng"); }}>
            <label class="field">
              <span class="field-label">Address of your SearXNG</span>
              <input
                class="input mono"
                type="url"
                inputmode="url"
                placeholder="https://…"
                value={url()}
                autocomplete="off"
                spellcheck={false}
                onInput={(e) => setUrl(e.currentTarget.value)}
              />
            </label>
            <HeaderEditor
              label="Headers"
              names={info()!.header_names}
              replacing={replacing()}
              rows={rows}
              setRows={setRows}
              onReplace={() => {
                setRows(info()!.header_names.map((key) => ({ key, value: "" })));
                setReplacing(true);
              }}
              onKeep={() => {
                setReplacing(false);
                setRows([]);
              }}
            />
            <div class="form-actions">
              <Show when={dirty()}>
                <button type="button" class="btn btn-ghost" onClick={() => { setError(null); reset(info()!); }}>
                  Discard
                </button>
              </Show>
              <button type="submit" class="btn btn-primary" disabled={busy() || !dirty()}>
                <Show when={busy()}>
                  <Spinner size={14} />
                </Show>
                Save
              </button>
            </div>
          </form>
        </Show>
        <Show when={error()}>
          <div class="form-error" role="alert">{error()}</div>
        </Show>
      </Card>
      <Advanced label="Search service keys" openFor={["web-search-keys"]}>
        <Card class="media-search search-keys-card">
          <Row id="web-search-keys" title="More services Tessera may ask" help="Each needs a key of your own." />
          <For each={SEARCH_KEYS}>
            {(k) => <SearchKeyRow provider={k} set={(info()!.keys ?? []).includes(k.id)} disabled={busy()} onSaved={(i) => { if (i) mutate(i); }} />}
          </For>
        </Card>
      </Advanced>
    </Show>
  );
}

const SEARCH_KEYS: { id: "brave" | "tavily"; name: string; hint: string }[] = [
  { id: "brave", name: "Brave Search", hint: "api.search.brave.com" },
  { id: "tavily", name: "Tavily", hint: "tavily.com" },
];

/** One write-only key: it's never shown again once saved, only whether it's set. */
function SearchKeyRow(props: { provider: (typeof SEARCH_KEYS)[number]; set: boolean; disabled: boolean; onSaved: (i: WebSearchInfo | null) => void }) {
  const [key, setKey] = createSignal("");
  holdUnsaved(() => !!key().trim());
  const [busy, setBusy] = createSignal<"save" | "remove" | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const store = async (value: string) => {
    setError(null);
    setBusy(value ? "save" : "remove");
    try {
      const next = await api.setSearchKey(props.provider.id, value);
      setKey("");
      props.onSaved(next && typeof next === "object" && Array.isArray((next as WebSearchInfo).keys) ? next : await api.getWebSearch().catch(() => null));
      toast({ level: "success", message: value ? `${props.provider.name} key saved` : `${props.provider.name} key removed`, timeout: 1800 });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div class="search-key">
      <div class="search-key-top">
        <span class="search-key-name">{props.provider.name}</span>
        <span class="search-key-host">{props.provider.hint}</span>
        <span class="spacer" />
        <Show when={props.set} fallback={<span class="search-key-state">Not set</span>}>
          <span class="search-key-state on">
            <Icon name="check" size={12} stroke={2.4} /> Saved
          </span>
        </Show>
      </div>
      <form
        class="search-key-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (key().trim() && !props.disabled && !busy()) void store(key().trim());
        }}
      >
        <input
          class="input mono"
          type="password"
          value={key()}
          placeholder={props.set ? "Saved. Paste a new key to replace it" : "Paste an API key"}
          aria-label={`${props.provider.name} API key`}
          autocomplete="off"
          spellcheck={false}
          onInput={(e) => setKey(e.currentTarget.value)}
        />
        <button type="submit" class="btn" disabled={!key().trim() || !!busy() || props.disabled}>
          <Show when={busy() === "save"}>
            <Spinner size={13} />
          </Show>
          {props.set ? "Replace" : "Save"}
        </button>
        <Show when={props.set}>
          <button type="button" class="btn btn-ghost" disabled={!!busy() || props.disabled} onClick={() => void store("")}>
            <Show when={busy() === "remove"}>
              <Spinner size={13} />
            </Show>
            Remove
          </button>
        </Show>
      </form>
      <Show when={error()}>
        <div class="form-error">{error()}</div>
      </Show>
    </div>
  );
}

/** The section: web search, the browser behind web views, then voice. */
export function WebTab() {
  return (
    <div class="stack">
      <WebSearchTab />
      <BrowserCard />
      <section class="stack" id="set-voice" aria-label="Voice">
        <Scope label="Voice" />
        <VoiceTab />
      </section>
    </div>
  );
}
