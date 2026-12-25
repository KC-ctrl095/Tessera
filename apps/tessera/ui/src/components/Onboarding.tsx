// Letting a device into Tessera: the first screen of the apps and of a browser, and the
// form that adds or edits a server (Settings → Connection).
//
// First run is one screen, whatever the device: the code (a browser), the square code to
// scan (a phone's app), or the link or address and code. Paired, it goes straight on:
// to connecting an AI when there is none yet, else into the chat (lib/enterApp.ts).
import { For, Index, Match, Show, Switch, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import "../styles/onboarding.css";
import "../styles/setup.css";
import "../styles/ux-start.css";
import { isLocalEndpoint, pairAndConnect, pairLinkAndConnect } from "../lib/app";
import { forgetServerEntry, saveServer } from "../lib/savedServers";
import { backend, webAccess } from "../lib/backend";
import { isDesktopApp } from "../lib/native";
import { INSTALL_COMMAND } from "../lib/repo";
import { defaultDeviceName, parsePairLink, suggestedName, type PairLinkInfo } from "../lib/pairing";
import type { ProbeResult, SavedServer } from "../lib/transport";
import { errorMessage, toast } from "../lib/ui";
import { isTauriMobile, touchUi } from "../lib/util";
import { enterApp } from "../lib/enterApp";
import { keepFieldInView } from "../lib/fieldInView";
import { CommandLine } from "./CommandLine";
import { useBackToClose } from "./primitives";
import { Icon, Logo, Spinner, type IconName } from "./icons";
import { MosaicArt } from "./Mosaic";

const isPairLink = (s: string) => /^\s*tessera:\/\/pair\?/.test(s);

interface HeaderRow {
  key: string;
  value: string;
  show: boolean;
}

export function normalizeEndpoint(s: string): string | null {
  let v = s.trim();
  if (!v) return null;
  if (!/^https?:\/\//i.test(v)) v = (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[\w-]+\.local\b|\[?::1)/.test(v) ? "http://" : "https://") + v;
  try {
    const u = new URL(v);
    return (u.origin + u.pathname).replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** The shared model behind the server fields: home + remote addresses, extras, headers. */
function useServerModel(initial?: SavedServer) {
  const eps = initial?.endpoints ?? [];
  const home = eps.find((e) => isLocalEndpoint(e)) ?? "";
  const remote = eps.find((e) => !isLocalEndpoint(e)) ?? "";
  const extra = eps.filter((e) => e !== home && e !== remote);
  const [m, setM] = createStore({
    name: initial?.name ?? "",
    home,
    remote,
    extra,
    headers: Object.entries(initial?.headers ?? {}).map(([key, value]): HeaderRow => ({ key, value, show: false })),
    advanced: false,
    probes: {} as Record<string, ProbeResult | "busy">,
  });
  const headerMap = () => {
    const out: Record<string, string> = {};
    for (const h of m.headers) if (h.key.trim()) out[h.key.trim()] = h.value;
    return out;
  };
  /** Endpoints in the order they are tried: home first. */
  const endpoints = (): { list: string[]; bad: boolean } => {
    const raw = [m.home, m.remote, ...m.extra].filter((x) => x.trim());
    const list = raw.map(normalizeEndpoint).filter((x): x is string => !!x);
    return { list: [...new Set(list)], bad: list.length !== raw.length };
  };
  const probe = async (key: string, value: string) => {
    const ep = normalizeEndpoint(value);
    if (!ep || !backend.probe) return;
    setM("probes", key, "busy");
    setM("probes", key, await backend.probe(ep, headerMap()));
  };
  /** Everything from a pairing link: addresses (home first), proxy headers, name. */
  const fill = (info: PairLinkInfo) => {
    const home = info.urls.find((u) => isLocalEndpoint(u)) ?? "";
    const remote = info.urls.find((u) => !isLocalEndpoint(u)) ?? "";
    const extra = info.urls.filter((u) => u !== home && u !== remote);
    setM({
      name: info.name || m.name,
      home,
      remote,
      extra,
      headers: Object.entries(info.headers).map(([key, value]): HeaderRow => ({ key, value, show: false })),
      advanced: false,
      probes: {},
    });
  };
  return { m, setM, headerMap, endpoints, probe, fill };
}

type Model = ReturnType<typeof useServerModel>;

function ProbeBadge(props: { p: ProbeResult | "busy" | undefined }) {
  return (
    <Show when={props.p}>
      {(p) => (
        <Show when={p() !== "busy"} fallback={<Spinner size={13} />}>
          <Show
            when={(p() as ProbeResult).ok}
            fallback={
              <span class="probe probe-bad" title={(p() as ProbeResult).error}>
                <Icon name="x" size={13} /> {(p() as ProbeResult).error}
              </span>
            }
          >
            <span class="probe probe-ok">
              <Icon name="check" size={13} /> Tessera {(p() as ProbeResult).version}
            </span>
          </Show>
        </Show>
      )}
    </Show>
  );
}

function AddressField(props: {
  model: Model;
  key: "home" | "remote";
  icon: "home" | "cloud";
  label: string;
  hint: string;
  placeholder: string;
  optional?: boolean;
  autofocus?: boolean;
  /** A whole pairing link pasted in here. */
  onLink?: (link: string) => void;
}) {
  const { m, setM, probe } = props.model;
  return (
    <div class="addr-field">
      <span class="addr-icon" classList={{ remote: props.icon === "cloud" }}>
        <Icon name={props.icon} size={16} />
      </span>
      <div class="addr-main">
        <label class="field-label" for={`addr-${props.key}`}>
          {props.label}
          <Show when={props.optional}>
            <span class="opt">optional</span>
          </Show>
        </label>
        <div class="addr-input">
          <input
            id={`addr-${props.key}`}
            class="input mono"
            type="url"
            inputmode="url"
            placeholder={props.placeholder}
            value={m[props.key]}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            autofocus={props.autofocus}
            onInput={(e) => {
              const v = e.currentTarget.value;
              // A link pasted in whole (typed ones are picked up on Continue).
              if (props.onLink && isPairLink(v) && v.length - m[props.key].length > 20) {
                e.currentTarget.value = m[props.key];
                return props.onLink(v.trim());
              }
              setM(props.key, v);
              setM("probes", props.key, undefined!);
            }}
          />
          <Show when={backend.probe}>
            <button type="button" class="btn btn-sm btn-ghost" disabled={!m[props.key].trim()} onClick={() => probe(props.key, m[props.key])}>
              Test
            </button>
          </Show>
        </div>
        <div class="addr-foot">
          <span class="field-help">{props.hint}</span>
          <ProbeBadge p={m.probes[props.key]} />
        </div>
      </div>
    </div>
  );
}

/** Home + remote addresses, with extra endpoints and proxy headers under "Advanced". `first`: a first run asks for one address, whichever it is. */
function ServerFields(props: { model: Model; autofocus?: boolean; showName?: boolean; first?: boolean; onLink?: (link: string) => void; children?: JSX.Element }) {
  const { m, setM, probe } = props.model;
  const Away = () => (
    <AddressField
      model={props.model}
      key="remote"
      icon="cloud"
      label="From anywhere"
      hint="If you set up an address for use away from home, enter it here."
      placeholder="https://tessera.example.com"
      optional
      onLink={props.onLink}
    />
  );
  return (
    <div class="server-fields" classList={{ first: props.first }}>
      <AddressField
        model={props.model}
        key="home"
        icon="home"
        label={props.first ? "Address" : "At home"}
        hint={props.first ? "It stands on the computer Tessera runs on." : "Use the address shown on the computer running Tessera."}
        placeholder="192.168.1.10:7878"
        autofocus={props.autofocus}
        onLink={props.onLink}
      />
      <Show when={!props.first}><Away /></Show>
      {props.children}
      <button type="button" class="disclosure" aria-expanded={m.advanced} onClick={() => setM("advanced", !m.advanced)}>
        <Icon name="chevronRight" size={14} class="disc-chev" />
        Advanced
        <Show when={m.extra.length + m.headers.length}>
          <span class="count">{m.extra.length + m.headers.length}</span>
        </Show>
      </button>
      <Show when={m.advanced}>
        <div class="advanced">
          <Show when={props.first}><Away /></Show>
          <Show when={props.showName}>
            <label class="field">
              <span class="field-label">Server name on this device</span>
              <input class="input" placeholder="Home server" value={m.name} onInput={(e) => setM("name", e.currentTarget.value)} autocomplete="off" />
            </label>
          </Show>
          <div class="field">
            <span class="field-label">More addresses</span>
            <span class="field-help">Extra ways for this app to reach the same server.</span>
            <Index each={m.extra}>
              {(ep, i) => (
                <div class="endpoint-row">
                  <input
                    class="input mono"
                    type="url"
                    inputmode="url"
                    placeholder="https://backup.example.com"
                    value={ep()}
                    aria-label={`Address ${i + 3}`}
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck={false}
                    onInput={(e) => setM("extra", i, e.currentTarget.value)}
                  />
                  <Show when={backend.probe}>
                    <button type="button" class="btn btn-sm btn-ghost" disabled={!ep().trim()} onClick={() => probe(`x${i}`, ep())}>
                      Test
                    </button>
                  </Show>
                  <button type="button" class="icon-btn" aria-label="Remove address" onClick={() => setM("extra", (l) => l.filter((_, j) => j !== i))}>
                    <Icon name="x" size={15} />
                  </button>
                </div>
              )}
            </Index>
            <button type="button" class="link-btn add-row" onClick={() => setM("extra", m.extra.length, "")}>
              <Icon name="plus" size={14} /> Add address
            </button>
          </div>
          <div class="field">
            <span class="field-label">Extra headers</span>
            <span class="field-help">
              For HTTPS addresses that require extra sign-in information, such as Cloudflare Access.
              <Show when={backend.kind === "browser"}> Browsers can't add headers to live connections; the apps can.</Show>
            </span>
            <For each={m.headers}>
              {(h, i) => (
                <div class="header-row">
                  <input class="input mono" placeholder="Header" value={h.key} aria-label="Header name" autocomplete="off" spellcheck={false} onInput={(e) => setM("headers", i(), "key", e.currentTarget.value)} />
                  <div class="secret">
                    <input
                      class="input mono"
                      type={h.show ? "text" : "password"}
                      placeholder="Value"
                      value={h.value}
                      aria-label="Header value"
                      autocomplete="off"
                      spellcheck={false}
                      onInput={(e) => setM("headers", i(), "value", e.currentTarget.value)}
                    />
                    <button type="button" class="icon-btn" aria-label={h.show ? "Hide value" : "Show value"} onClick={() => setM("headers", i(), "show", !h.show)}>
                      <Icon name={h.show ? "eyeOff" : "eye"} size={16} />
                    </button>
                  </div>
                  <button type="button" class="icon-btn" aria-label="Remove header" onClick={() => setM("headers", (l) => l.filter((_, j) => j !== i()))}>
                    <Icon name="x" size={15} />
                  </button>
                </div>
              )}
            </For>
            <div class="row gap wrap">
              <button type="button" class="link-btn add-row" onClick={() => setM("headers", m.headers.length, { key: "", value: "", show: true })}>
                <Icon name="plus" size={14} /> Add header
              </button>
              <button
                type="button"
                class="link-btn add-row"
                onClick={() =>
                  setM("headers", (l) => [
                    ...l.filter((x) => x.key.trim()),
                    { key: "CF-Access-Client-Id", value: "", show: true },
                    { key: "CF-Access-Client-Secret", value: "", show: false },
                  ])
                }
              >
                <Icon name="key" size={14} /> Cloudflare Access
              </button>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
}

function CodeInput(props: { value: string; onInput: (v: string) => void; autofocus?: boolean; busy?: boolean; bad?: boolean; describedby?: string; ref?: (el: HTMLInputElement) => void }) {
  let el!: HTMLInputElement;
  onMount(() => props.autofocus && requestAnimationFrame(() => el.focus()));
  return (
    <input
      ref={(e) => (el = e, props.ref?.(e))}
      class="input code-input"
      readOnly={props.busy}
      aria-invalid={props.bad || undefined}
      aria-describedby={props.describedby}
      inputmode="numeric"
      autocomplete="one-time-code"
      placeholder="1234-5678"
      maxLength={12}
      value={props.value}
      aria-label="Pairing code"
      onInput={(e) => {
        // Keep digits; show 8-digit codes as 1234-5678 while typing.
        const d = e.currentTarget.value.replace(/\D/g, "").slice(0, 8);
        const v = d.length > 4 && d.length !== 6 ? `${d.slice(0, 4)}-${d.slice(4)}` : d;
        e.currentTarget.value = v;
        props.onInput(v);
      }}
    />
  );
}

const digits = (s: string) => s.replace(/\D/g, "");
/** 12345678 → 1234-5678, as the code field shows it. */
const prettyCode = (c: string) => {
  const d = digits(c);
  return d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4)}` : d;
};

/** Where a code comes from: from a person, for most; whoever set it up themselves finds the ways one press deeper. */
function PairHelp() {
  return (
    <div class="field-help pair-help">
      Ask whoever set up Tessera for the code. It works once, for 10 minutes.
      <details>
        <summary>
          I set it up myself <Icon name="chevronRight" size={12} />
        </summary>
        It is in Tessera on another device, under <b>Settings → Devices → Add…</b>
        <Show when={!webAccess}>, or type <code>tessera pair</code> on its computer</Show>.
      </details>
    </div>
  );
}

/** What can be said about a code before anybody is asked. */
function codeProblem(code: string): string | null {
  const n = digits(code).length;
  if (n === 8) return null;
  return n ? `The code has 8 numbers, this one has ${n}.` : "Type the 8 numbers of your code.";
}

/**
 * What went wrong, for the person in front of it. The server says the same of a wrong code and of an old
 * one (docs/SECURITY.md), so both are named, with what to do about either.
 */
export function pairingError(err: unknown) {
  const message = errorMessage(err);
  if (/invalid or expired pairing code|wrong pairing code$/i.test(message)) return "That code does not work. Check the numbers, or get a new one.";
  if (/now cancelled/i.test(message)) return "That was wrong too often, so this code is used up. Get a new one.";
  if (/pairing code expired|already used/i.test(message)) return "That code is too old or was used already. Get a new one.";
  if (/too many pairing/i.test(message)) return "Too many wrong codes. Wait a few minutes, then try again.";
  if (/could ?n.t reach|could not reach|couldn't start encrypted|failed to fetch|unreachable/i.test(message))
    return backend.sameOrigin ? "Tessera can't be reached right now. Check your connection, then try again." : "Nothing answers at that address. Check it, and that this device is on the same network.";
  return message;
}

function FormError(props: { error: string | null; warn?: boolean; children?: JSX.Element }) {
  return (
    <Show when={props.error}>
      <div class="form-error" classList={{ warn: !!props.warn }} role="alert">
        <Icon name={props.warn ? "shieldAlert" : "alertCircle"} size={16} />
        <div class="grow">
          <span>{props.error}</span>
          {props.children}
        </div>
      </div>
    </Show>
  );
}

/** A phone pointing at a QR code on a laptop. */
function ScanArt() {
  return (
    <svg class="route-art scan-art" viewBox="0 0 360 140" aria-hidden="true">
      <defs>
        <linearGradient id="sa-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="var(--accent)" />
          <stop offset="1" stop-color="var(--accent-2)" />
        </linearGradient>
      </defs>
      <g transform="translate(40 26)">
        <rect x="0" y="0" width="150" height="92" rx="9" class="ra-box" />
        <rect x="-12" y="96" width="174" height="7" rx="3.5" class="ra-box" />
        <g transform="translate(51 12)">
          <rect x="0" y="0" width="48" height="48" rx="4" fill="#fff" />
          <rect x="5" y="5" width="12" height="12" rx="2" fill="#111" />
          <rect x="31" y="5" width="12" height="12" rx="2" fill="#111" />
          <rect x="5" y="31" width="12" height="12" rx="2" fill="#111" />
          <rect x="22" y="22" width="5" height="5" fill="#111" />
          <rect x="31" y="31" width="5" height="5" fill="#111" />
          <rect x="38" y="36" width="5" height="7" fill="#111" />
          <rect x="22" y="33" width="5" height="10" fill="#111" />
        </g>
        <text x="75" y="80" class="ra-text">Settings → Devices</text>
      </g>
      <g transform="translate(236 14)">
        <rect x="0" y="0" width="74" height="118" rx="14" class="ra-box" />
        <rect x="7" y="12" width="60" height="88" rx="6" class="ra-screen" />
        <path d="M18 34v-8h8M48 26h8v8M56 76v8h-8M26 84h-8v-8" fill="none" stroke="url(#sa-g)" stroke-width="2.5" stroke-linecap="round" />
        <line x1="17" y1="55" x2="57" y2="55" stroke="url(#sa-g)" stroke-width="2" class="scan-line" />
      </g>
      <path d="M204 62 C 216 58, 222 58, 230 60" class="ra-line remote" />
    </svg>
  );
}

/**
 * This device's name for pairing: `kept` (pairing again keeps it), else the
 * best guess (the phone's model, the computer's name), until the user types.
 */
function deviceNameSignal(kept?: string): [() => string, (v: string) => void] {
  let typed = !!kept;
  const [name, setName] = createSignal(kept ?? defaultDeviceName());
  if (!typed) void suggestedName(defaultDeviceName()).then((n) => !typed && setName(n));
  return [
    name,
    (v: string) => {
      typed = true;
      setName(v);
    },
  ];
}

/**
 * Add/pair a server (modal, settings), or edit a saved one. `repair` pairs
 * an existing server again and replaces its entry on success.
 */
export function ServerForm(props: { mode: "pair" | "edit"; initial?: SavedServer; repair?: boolean; onDone?: () => void; onCancel?: () => void }) {
  const simple = backend.sameOrigin;
  const model = useServerModel(props.initial);
  const [code, setCode] = createSignal("");
  const [device, setDevice] = deviceNameSignal(props.initial?.deviceName);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // A pasted pairing link fills everything in. Left as it is, pairing goes
  // through the link, so the server's key is checked against it.
  let fromLink: { raw: string; info: PairLinkInfo } | null = null;
  const onLink = (raw: string) => {
    const info = parsePairLink(raw);
    if (typeof info === "string") return setError(info);
    setError(null);
    model.fill(info);
    setCode(prettyCode(info.code));
    fromLink = { raw, info };
  };
  const unchangedLink = (list: string[]): string | null => {
    if (!fromLink || !backend.pairLink) return null;
    const { raw, info } = fromLink;
    const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    const urls = info.urls.map((u) => normalizeEndpoint(u) ?? u);
    const hdrs = (h: Record<string, string>) => Object.entries(h).map(([k, v]) => `${k}:${v}`);
    const ok = same(list, urls) && same(hdrs(model.headerMap()), hdrs(info.headers)) && digits(code()) === digits(info.code) && (!model.m.name.trim() || model.m.name.trim() === info.name);
    return ok ? raw : null;
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    const typed = [model.m.home, model.m.remote].find(isPairLink);
    if (props.mode === "pair" && typed) return onLink(typed.trim());
    const { list, bad } = simple ? { list: [location.origin], bad: false } : model.endpoints();
    if (!list.length) return setError("Add your server's address, e.g. 192.168.1.10:7878");
    if (bad) return setError("One of the addresses isn't a valid URL.");
    if (props.mode === "edit" && props.initial) {
      setBusy(true);
      try {
        await saveServer({ ...props.initial, name: model.m.name.trim() || props.initial.name, endpoints: list, headers: model.headerMap() });
        props.onDone?.();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
      return;
    }
    const wrong = codeProblem(code());
    if (wrong) return setError(wrong);
    setBusy(true);
    try {
      const link = unchangedLink(list);
      const deviceName = device().trim() || defaultDeviceName();
      const saved = link
        ? await pairLinkAndConnect(link, deviceName)
        : await pairAndConnect({ endpoints: list, headers: model.headerMap(), code: code().trim(), deviceName, name: model.m.name.trim() });
      if (props.repair && props.initial && props.initial.id !== saved.id) await forgetServerEntry(props.initial.id);
      toast({
        level: "success",
        title: `Paired with ${saved.name}`,
        message: saved.fingerprint ? `Server key ${saved.fingerprint}. It should match what \`tessera pair\` showed.` : "This device is ready.",
        timeout: 9000,
      });
      props.onDone?.();
    } catch (err) {
      setError(pairingError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="server-form" onSubmit={submit} novalidate>
      <Show when={!simple}>
        <p class="field-help">How this app connects. These addresses are saved on this device only.</p>
        <ServerFields model={model} showName autofocus={props.mode === "pair" && !props.repair} onLink={props.mode === "pair" ? onLink : undefined} />
      </Show>
      <Show when={props.mode === "pair"}>
        <label class="field">
          <span class="field-label">Pairing code</span>
          <CodeInput value={code()} onInput={setCode} autofocus={simple || props.repair} />
          <PairHelp />
        </label>
        <label class="field">
          <span class="field-label">This device's name</span>
          <input class="input" value={device()} onInput={(e) => setDevice(e.currentTarget.value)} autocomplete="off" />
        </label>
      </Show>
      <FormError error={error()} />
      <div class="form-actions">
        <Show when={props.onCancel}>
          <button type="button" class="btn btn-ghost" onClick={props.onCancel}>
            Cancel
          </button>
        </Show>
        <button type="submit" class="btn btn-primary" disabled={busy()}>
          <Show when={busy()}>
            <Spinner size={15} />
          </Show>
          {props.mode === "edit" ? "Save" : busy() ? "Pairing…" : props.repair ? "Pair again" : "Pair & connect"}
        </button>
      </div>
    </form>
  );
}

/** How a first run starts: phones scan the square code, the desktop app takes the pairing link, browsers have only the code. */
type Way = "code" | "scan" | "link" | "manual";

/** A pasted pairing link, read back: which server, its addresses, and what comes along (never the secrets themselves). */
function LinkSummary(props: { info: PairLinkInfo; keyChecked: boolean; onClear: () => void }) {
  const names = () => Object.keys(props.info.headers);
  return (
    <div class="link-summary" aria-live="polite">
      <div class="ls-head">
        <Icon name="check" size={14} />
        <span class="grow">
          Pairing link for <b>{props.info.name || "your server"}</b>
        </span>
        <button type="button" class="link-btn" onClick={() => props.onClear()}>
          Paste another
        </button>
      </div>
      <ul class="ls-urls">
        <For each={props.info.urls}>
          {(u) => (
            <li>
              <Icon name={isLocalEndpoint(u) ? "home" : "cloud"} size={14} />
              <span class="mono">{u}</span>
              <span class="ls-where">{isLocalEndpoint(u) ? "at home" : "anywhere"}</span>
            </li>
          )}
        </For>
      </ul>
      <Show when={names().length}>
        <div class="ls-line">
          <Icon name="key" size={13} />
          {names().some((n) => /^cf-access-/i.test(n)) ? "Cloudflare Access keys included" : `Extra headers included (${names().join(", ")})`}
        </div>
      </Show>
      <Show when={props.keyChecked && props.info.fingerprint}>
        <div class="ls-line">
          <Icon name="lock" size={13} />
          <span>
            Server key <span class="mono">{props.info.fingerprint}</span>, checked as it pairs
          </span>
        </div>
      </Show>
    </div>
  );
}

/** First run: let this device in, on one screen, and go on. */
export function Onboarding(props: { onBack?: () => void } = {}) {
  const simple = backend.sameOrigin;
  const model = useServerModel();
  const [code, setCode] = createSignal("");
  const [device, setDevice] = deviceNameSignal();
  const [busy, setBusy] = createSignal(false);
  /** What is wrong, in the room kept for it under the field, and what a technician would want to know. */
  const [error, setError] = createSignal<string | null>(null);
  const [detail, setDetail] = createSignal<string | null>(null);
  const [warnError, setWarnError] = createSignal(false);
  const [permDenied, setPermDenied] = createSignal(false);
  const [editName, setEditName] = createSignal(false);
  const first: Way = simple ? "code" : isTauriMobile ? "scan" : isDesktopApp ? "link" : "manual";
  const [way, setWay] = createSignal<Way>(first);
  const [link, setLink] = createSignal("");
  const linkInfo = createMemo(() => (link().trim() ? parsePairLink(link()) : null));
  const goodLink = () => {
    const i = linkInfo();
    return i && typeof i !== "string" ? i : null;
  };
  // A link pasted in whole is put away once read (it holds secrets); one being typed stays in view.
  const [tucked, setTucked] = createSignal(false);
  let pairBtn: HTMLButtonElement | undefined;
  let codeEl: HTMLInputElement | undefined;
  /** The code that was refused last: it isn't sent again by itself. */
  let refused = "";

  const say = (text: string | null, more: string | null = null) => {
    setError(text);
    setDetail(more);
    setWarnError(false);
  };
  // The phone's Back leaves another way in for the one it came from; what was typed stays.
  let leaveWay: (() => void) | undefined;
  onCleanup(() => leaveWay?.());
  const goWay = (w: Way) => {
    if (busy()) return;
    say(null);
    setWay(w);
    leaveWay?.();
    leaveWay = w === first ? undefined : useBackToClose(() => ((leaveWay = undefined), goWay(first)));
  };
  const pastedLink = (l: string) => {
    setLink(l);
    setTucked(true);
    goWay("link");
  };
  const name = () => device().trim() || defaultDeviceName();

  /** Pair, then on to the next screen; the button stays busy until that one is ready. */
  const letIn = async (pair: () => Promise<SavedServer>) => {
    say(null);
    setBusy(true);
    try {
      await pair();
      leaveWay?.(); // let in: Back leads to no code any more
      leaveWay = undefined;
      await enterApp();
    } catch (err) {
      const raw = errorMessage(err);
      const text = pairingError(err);
      say(text, text === raw ? null : raw);
      // A key mismatch means something may be intercepting: say so loudly.
      setWarnError(/intercept|doesn.t match|does not match/i.test(raw));
      return false;
    } finally {
      setBusy(false);
    }
    return true;
  };

  /** Pair with everything from a scanned or pasted link; the apps check the server's key against it. */
  const pairWithLink = (raw: string) => {
    const info = parsePairLink(raw);
    if (typeof info === "string") return void say(info);
    void letIn(() =>
      backend.pairLink
        ? pairLinkAndConnect(raw.trim(), name(), { stay: true })
        : pairAndConnect({ endpoints: info.urls, headers: info.headers, code: info.code, deviceName: name(), name: info.name }, { stay: true }),
    );
  };

  const scanNow = async () => {
    say(null);
    setPermDenied(false);
    let text: string | null;
    try {
      const bs = await import("@tauri-apps/plugin-barcode-scanner");
      let perm = await bs.checkPermissions();
      if (perm !== "granted") perm = await bs.requestPermissions();
      if (perm !== "granted") {
        setPermDenied(true);
        say("Tessera needs the camera to scan the code. Allow it, or use another way below.");
        return;
      }
      const { scanQr } = await import("./Scanner");
      text = await scanQr();
    } catch (err) {
      const msg = errorMessage(err);
      if (!/cancel/i.test(msg)) say(msg);
      return;
    }
    if (text === null) return; // backed out of the camera
    if (!isPairLink(text)) return say("That is another kind of code. Scan the one Tessera shows under Settings → Devices → Add…");
    pairWithLink(text);
  };
  const openCameraSettings = async () => {
    try {
      const bs = await import("@tauri-apps/plugin-barcode-scanner");
      await bs.openAppSettings();
    } catch {
      /* not available */
    }
  };

  /** The typed code (and, in the apps, the address with it). */
  const pairTyped = async (e?: Event) => {
    e?.preventDefault();
    if (busy()) return;
    const typed = [model.m.home, model.m.remote].find(isPairLink);
    if (typed) return pastedLink(typed.trim());
    const { list, bad } = simple ? { list: [location.origin], bad: false } : model.endpoints();
    if (!list.length) return say("Type the address of your Tessera, for example 192.168.1.10:7878.");
    if (bad) return say("That is not an address. It looks like 192.168.1.10:7878 or https://tessera.example.com.");
    const wrong = codeProblem(code());
    if (wrong) {
      say(wrong);
      codeEl?.focus();
      return;
    }
    const tried = digits(code());
    const ok = await letIn(() => pairAndConnect({ endpoints: list, headers: model.headerMap(), code: code().trim(), deviceName: name(), name: model.m.name.trim() }, { stay: true }));
    if (ok || !/code/i.test(error() ?? "")) return;
    // Refused: typing starts it anew, and a single number can still be put right.
    refused = tried;
    codeEl?.focus();
    codeEl?.select();
  };
  const typeCode = (v: string) => {
    setCode(v);
    say(null);
    // The last number is the last thing to do: no button to look for.
    if (simple && digits(v).length === 8 && digits(v) !== refused) void pairTyped();
  };

  /** "This phone will appear as …", changeable in place. */
  const DeviceNameLine = () => (
    <div class="device-name-line">
      <span class="muted small">
        {simple ? "This browser" : touchUi() ? "This device" : "This computer"} will appear as <Show when={!editName()}><b>{name()}</b></Show>
      </span>
      <Show
        when={editName()}
        fallback={
          <button type="button" class="link-btn" onClick={() => setEditName(true)}>
            Change
          </button>
        }
      >
        <input
          class="input"
          value={device()}
          aria-label="This device's name"
          ref={(el) => requestAnimationFrame(() => el.select())}
          onInput={(e) => setDevice(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            setEditName(false);
          }}
          onBlur={() => setEditName(false)}
          autocomplete="off"
        />
      </Show>
    </div>
  );
  /** Room for two lines, so nothing below moves when it speaks. */
  const Says = () => (
    <div class="onb-says" id="onb-says" classList={{ warn: warnError() }} role="alert">
      <Show when={error()}>
        <span>{error()}</span>
        <Show when={permDenied()}>
          {" "}
          <button type="button" class="link-btn" onClick={() => void openCameraSettings()}>
            Open app settings
          </button>
        </Show>
        <Show when={!simple && detail()}>
          <details class="onb-detail">
            <summary>Details</summary>
            {detail()}
          </details>
        </Show>
      </Show>
    </div>
  );
  const Go = (p: { disabled?: boolean; ref?: (el: HTMLButtonElement) => void }) => (
    <button ref={p.ref} type="submit" class="btn btn-primary btn-xl full" disabled={busy() || p.disabled}>
      <Show when={busy()}>
        <Spinner size={16} />
      </Show>
      {busy() ? "Connecting…" : "Connect"}
    </button>
  );
  const Other = (p: { to: Way; icon: IconName; children: string }) => (
    <Show when={way() !== p.to}>
      <button type="button" class="btn btn-ghost btn-lg full" onClick={() => goWay(p.to)}>
        <Icon name={p.icon} size={16} /> {p.children}
      </button>
    </Show>
  );
  const OtherWays = () => (
    <div class="onb-ways">
      <Show when={isTauriMobile}>
        <Other to="scan" icon="scan">Scan the square code</Other>
      </Show>
      <Other to="link" icon="link">Paste a pairing link</Other>
      <Other to="manual" icon="pencil">Type the address and code</Other>
      <Show when={props.onBack}>
        <button type="button" class="btn btn-ghost btn-lg full" onClick={() => props.onBack?.()}>
          <Icon name="arrowLeft" size={16} /> Run Tessera on this computer instead
        </button>
      </Show>
    </div>
  );

  return (
    <div class="onboarding" ref={(el) => onCleanup(keepFieldInView(el))}>
      <div class="onb-stage">
        <MosaicArt class="onb-mosaic" seed={3} width={760} height={200} cell={15} focus={[0.5, 0.7]} />
        <div class="onb-card">
          <Logo size={34} />
          <Switch>
            <Match when={way() === "code"}>
              <form class="onb-body" onSubmit={pairTyped} novalidate>
                <h1 class="serif">Enter your code</h1>
                <div class="pair-box" data-keep>
                  <CodeInput value={code()} onInput={typeCode} autofocus busy={busy()} bad={!!error()} describedby="onb-says" ref={(el) => (codeEl = el)} />
                  <Says />
                </div>
                <Go />
                <div class="onb-foot">
                  <PairHelp />
                  <DeviceNameLine />
                </div>
              </form>
            </Match>
            <Match when={way() === "scan"}>
              <div class="onb-body">
                <h1 class="serif">Connect to your Tessera</h1>
                <p class="onb-lede">
                  Scan the square code Tessera shows under <b>Settings → Devices → Add…</b> on another device, or at the end of its installation.
                </p>
                <ScanArt />
                <Says />
                <button type="button" class="btn btn-primary btn-xl full" disabled={busy()} onClick={() => void scanNow()}>
                  <Show when={busy()} fallback={<Icon name="scan" size={18} />}>
                    <Spinner size={16} />
                  </Show>
                  {busy() ? "Connecting…" : "Scan the code"}
                </button>
                <OtherWays />
                <div class="onb-foot">
                  <DeviceNameLine />
                </div>
              </div>
            </Match>
            <Match when={way() === "link"}>
              <form
                class="onb-body"
                onSubmit={(e) => {
                  e.preventDefault();
                  pairWithLink(link());
                }}
                novalidate
              >
                <h1 class="serif">Connect to your Tessera</h1>
                <p class="onb-lede">
                  Paste the link from <code>tessera pair</code> on its computer, or from <b>Settings → Devices → Add…</b> in Tessera on another device.
                </p>
                <Show when={!(goodLink() && tucked())}>
                  <label class="field">
                    <span class="field-label">Pairing link</span>
                    <textarea
                      class="input mono link-input"
                      rows={3}
                      placeholder="tessera://pair?…"
                      value={link()}
                      onInput={(e) => {
                        const v = e.currentTarget.value;
                        say(null);
                        setTucked(v.length - link().length > 20);
                        setLink(v);
                        if (goodLink() && tucked()) requestAnimationFrame(() => pairBtn?.focus());
                      }}
                      autocomplete="off"
                      autocapitalize="off"
                      spellcheck={false}
                      ref={(el) => !isTauriMobile && requestAnimationFrame(() => el.focus())}
                    />
                  </label>
                </Show>
                <Show when={goodLink()}>
                  {(i) => (
                    <LinkSummary
                      info={i()}
                      keyChecked={!!backend.pairLink}
                      onClear={() => {
                        setLink("");
                        setTucked(false);
                        say(null);
                      }}
                    />
                  )}
                </Show>
                <Show when={typeof linkInfo() === "string"} fallback={<Says />}>
                  <div class="onb-says">{linkInfo() as string}</div>
                </Show>
                <Go disabled={!goodLink()} ref={(el) => (pairBtn = el)} />
                <OtherWays />
                <div class="onb-foot">
                  <DeviceNameLine />
                </div>
              </form>
            </Match>
            <Match when={way() === "manual"}>
              <form
                class="onb-body"
                onSubmit={pairTyped}
                onKeyDown={(e) => {
                  // Enter goes on to what is still empty, not to a complaint about it.
                  if (e.key !== "Enter" || (e.target as HTMLElement).id !== "addr-home" || code()) return;
                  e.preventDefault();
                  codeEl?.focus();
                }}
                novalidate
              >
                <h1 class="serif">Connect to your Tessera</h1>
                <Show when={props.onBack}>
                  <div class="onb-howto">
                    <p class="onb-lede">Not installed there yet? Run this on that computer:</p>
                    <CommandLine text={INSTALL_COMMAND} />
                  </div>
                </Show>
                <ServerFields model={model} first autofocus={!isTauriMobile} showName onLink={pastedLink}>
                  <div class="field" data-keep>
                    <label class="field-label" for="onb-code">Code</label>
                    <CodeInput value={code()} onInput={typeCode} busy={busy()} bad={!!error()} describedby="onb-says" ref={(el) => ((codeEl = el), (el.id = "onb-code"))} />
                    <Says />
                  </div>
                </ServerFields>
                <Go />
                <OtherWays />
                <div class="onb-foot">
                  <PairHelp />
                  <DeviceNameLine />
                </div>
              </form>
            </Match>
          </Switch>
        </div>
      </div>
    </div>
  );
}
