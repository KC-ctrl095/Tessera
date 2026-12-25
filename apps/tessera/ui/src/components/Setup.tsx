// The first run around letting a device in (components/Onboarding.tsx).
//
// · SetupStart (desktop app, before any server): run Tessera on this computer (the shell
//   starts it and connects, no code) or connect to another one.
// · SetupWizard (let in, and the server has no AI yet): connect one, on one screen. The
//   moment one is connected the chat is there. Other devices, away from home and what keeps
//   you safe aren't needed to say hello: they are in Settings, and a quiet line under the
//   first chat leads there (components/chat/Beginning.tsx).
import { For, Match, Show, Switch, createMemo, createResource, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import "../styles/onboarding.css";
import "../styles/setup.css";
import "../styles/ux-start.css";
import type { ClaudeCodeInfo } from "../proto/ClaudeCodeInfo";
import type { ModelRef } from "../proto/ModelRef";
import type { ProviderInfo } from "../proto/ProviderInfo";
import { adoptLocalServer } from "../lib/app";
import { KEY_SERVICES, connectProvider, startModel } from "../lib/connectProvider";
import { enterApp } from "../lib/enterApp";
import { bringIntoView, keepFieldInView } from "../lib/fieldInView";
import { localServerCancel, localServerDetect, localServerStart } from "../lib/native";
import { onLocalServerStep } from "../lib/pairing";
import { installCommandHere } from "../lib/repo";
import { keptSignIn } from "../lib/signin";
import { api, call, modelLabel, refreshProviders, setState, state } from "../lib/store";
import { errorMessage, toastError } from "../lib/ui";
import { holdUnsaved, leaveForm } from "../lib/unsaved";
import { lsSet, openExternal, plural, touchUi } from "../lib/util";
import { focusComposer } from "../lib/workspace";
import { ModelMenu } from "./chat/Pickers";
import { CommandLine } from "./CommandLine";
import { Icon, Logo, Spinner, Tessellate } from "./icons";
import { MosaicArt } from "./Mosaic";
import { Popover, useBackToClose } from "./primitives";
import ChatGptSignIn from "./signin/ChatGpt";
import ClaudeSignIn from "./signin/Claude";

/** The mosaic behind every first-run card: always the same one, so going on moves nothing. */
const Backdrop = () => <MosaicArt class="onb-mosaic" seed={3} width={760} height={200} cell={15} focus={[0.5, 0.7]} />;

// ── Where should Tessera run? (desktop app) ───────────────────────────────

/** The desktop app runs on Windows: the server it starts here does too. */
const onWindows = () => /win/i.test(navigator.platform);
/** What "Stop waiting" says (the desktop shell says the same). */
const STOPPED_WAITING =
  "Stopped waiting. Tessera may still be starting in the background: press “Try again” in a moment to connect to it.";

export function SetupStart(props: { onRemote: () => void }) {
  const [info, { refetch }] = createResource(() => localServerDetect().catch(() => null));
  const [autostart, setAutostart] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // While it starts: what it is doing, for how long, and a way out.
  const [step, setStep] = createSignal<string | null>(null);
  const [seconds, setSeconds] = createSignal(0);
  const [stopping, setStopping] = createSignal(false);
  let stopFollowing: (() => void) | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;
  const settle = () => {
    stopFollowing?.();
    stopFollowing = undefined;
    if (ticker) clearInterval(ticker);
    ticker = undefined;
  };
  onCleanup(settle);
  // This try: when it began (the shell knows it by that) and whether "Stop
  // waiting" came before the start even reached the shell.
  let attempt = 0;
  let stopped = false;
  const start = async () => {
    setError(null);
    setStep(null);
    setSeconds(0);
    setStopping(false);
    setBusy(true);
    const began = Date.now();
    attempt = began;
    stopped = false;
    ticker = setInterval(() => setSeconds(Math.floor((Date.now() - began) / 1000)), 1000);
    stopFollowing = await onLocalServerStep((s) => setStep(s.message)).catch(() => undefined);
    try {
      if (stopped) throw new Error(STOPPED_WAITING);
      const id = await localServerStart(autostart(), began);
      if (!id) throw new Error("This version of the app can't start a server yet.");
      await adoptLocalServer(id);
      await enterApp();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      settle();
      setBusy(false);
    }
  };
  const stopWaiting = async () => {
    stopped = true;
    setStopping(true);
    await localServerCancel(attempt).catch(() => null);
  };
  return (
    <div class="onboarding setup-start">
      <div class="onb-stage">
        <Backdrop />
        <div class="onb-card">
          <Logo size={34} />
          <div class="onb-body">
            <h1 class="serif">Where should Tessera run?</h1>
            <p class="onb-lede">Your chats are kept there, and your phone and other devices connect to it. This computer is the simplest.</p>
            <Switch>
              <Match when={info.loading}>
                <div class="muted small row gap">
                  <Tessellate size={9} /> Looking for Tessera on this computer…
                </div>
              </Match>
              <Match when={!info()}>
                <p class="field-help">This app can't start a server here. Choose “Connect to an existing server” instead.</p>
              </Match>
              <Match when={!info()!.available}>
                <div class="stack tight">
                  <p class="field-help">The Tessera server isn't installed on this computer yet. One command in a terminal installs it (no admin rights needed):</p>
                  <CommandLine text={installCommandHere()} />
                  <p class="field-help">Then come back here and check again.</p>
                </div>
                <button type="button" class="btn btn-primary btn-xl full" onClick={() => void refetch()}>
                  <Icon name="refresh" size={16} /> Check again
                </button>
              </Match>
              <Match when={info()}>
                {(i) => (
                  <>
                    {/* One that runs already was started its own way: Settings, Devices says how. */}
                    <Show when={!i().running}>
                      <div>
                        <label class="inline-toggle">
                          <input type="checkbox" checked={autostart()} onChange={(e) => setAutostart(e.currentTarget.checked)} />
                          {onWindows() ? "Keep Tessera running: start it when I sign in to Windows" : "Start Tessera when I log in"}
                        </label>
                        <Show when={onWindows()}>
                          <p class="field-help setup-keep-on">
                            {autostart()
                              ? "It keeps running with this window closed, and this PC stays awake while it's plugged in, so your phone can reach it any time. The screen still turns off."
                              : "It runs until you restart or shut down this PC. Your phone can't reach it while the PC is asleep or off."}
                          </p>
                        </Show>
                      </div>
                    </Show>
                    <button type="button" class="btn btn-primary btn-xl full" disabled={busy()} onClick={() => void start()}>
                      <Show when={busy()}>
                        <Spinner size={16} />
                      </Show>
                      {busy() ? "Starting Tessera…" : error() ? "Try again" : i().running ? "Connect to it" : "Start Tessera here"}
                    </button>
                  </>
                )}
              </Match>
            </Switch>
            <Show when={busy()}>
              <div class="setup-start-status" role="status" aria-live="polite">
                <span class="setup-start-step">{step() ?? "Starting…"}</span>
                <span class="muted small setup-start-time">{seconds()} s</span>
                <button type="button" class="btn btn-sm" disabled={stopping()} onClick={() => void stopWaiting()}>
                  {stopping() ? "Stopping…" : "Stop waiting"}
                </button>
              </div>
            </Show>
            <Show when={error()}>
              <div class="form-error" role="alert">{error()}</div>
            </Show>
            <Show when={!busy()}>
              <div class="onb-ways">
                <button type="button" class="btn btn-ghost btn-lg full setup-elsewhere" onClick={() => props.onRemote()}>
                  <Icon name="server" size={16} /> Connect to an existing server
                </button>
              </div>
            </Show>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Connect an AI (let in, and none is there yet) ──────────────────────────

/** A model server on the Tessera computer or its network, as opposed to a service on the internet. */
const ownComputer = (url: string) => /^https?:\/\/(localhost|127\.|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[^/:]*\.local\b)/i.test(url);
const ready = (p: ProviderInfo | undefined): p is ProviderInfo => !!p?.authenticated && !p.offline && p.models.length > 0;
/** Opened by a key, and it answers: connected, whether a model of it was chosen yet or not. */
const keyed = (p: ProviderInfo) => p.auth === "api_key" && p.kind !== "claude_code" && ready(p);

/** What was typed and not connected yet: closing this screen and coming back finds it again. A key is never kept. */
const [address, setAddress] = createSignal("");

/** A service on the internet that can't be reached: it is never the key's or the person's fault. */
const unreachable = (who: string) => `${who} doesn't answer. Is the computer running Tessera online?`;

type UseIt = (p: ProviderInfo, model?: string) => Promise<void>;

/** One way to an AI: its name, what it needs (or what came of trying), its button, and what opens under it. */
function Way(props: { id: string; title: string; about: string; said?: string | null; button?: JSX.Element; children?: JSX.Element }) {
  return (
    <section class={`ai-way ai-${props.id}`} aria-labelledby={`ai-${props.id}-title`}>
      <div class="ai-head">
        <div class="grow">
          <h2 id={`ai-${props.id}-title`}>{props.title}</h2>
          <p classList={{ "ai-said": !!props.said }} aria-live="polite">
            {props.said || props.about}
          </p>
        </div>
        {props.button}
      </div>
      {props.children}
    </section>
  );
}

/** What a part has to say, in room that is always there: nothing under it moves. */
const Says = (props: { children: JSX.Element }) => (
  <div class="onb-says" role="status">
    {props.children}
  </div>
);

type Part = "chatgpt" | "claude" | "key";

export function SetupWizard(props: { onClose: () => void }) {
  let root!: HTMLDivElement;
  const [open, setOpen] = createSignal<Part | null>(null);
  const [busy, setBusy] = createSignal(false);
  /** Signed in: it says so for a moment, and nothing is left to press. */
  const [signed, setSigned] = createSignal(false);
  /** What came of ChatGPT's sign-in besides an AI. */
  const [refused, setRefused] = createSignal<string | null>(null);
  const codex = () => state.providers.find((p) => p.kind === "openai_codex");
  const codexId = () => codex()?.id ?? "openai-codex";
  const claude = () => state.providers.find((p) => p.kind === "claude_code");
  const [claudeInfo, setClaudeInfo] = createSignal<ClaudeCodeInfo | null>(null);
  const claudeSigned = () => !!claudeInfo()?.signed_in && !claudeInfo()?.api_key && ready(claude());
  /** (On Windows it may still have to be allowed: the same place asks for that.) */
  const claudeReady = () => claudeSigned() && !claudeInfo()?.needs_guard;

  // The phone's Back closes what is open; from the bare screen it goes to the chat, which leads back here.
  let leave: (() => void) | undefined;
  const show = (part: Part | null) => {
    leave?.();
    leave = undefined;
    setOpen(part);
    if (!part) return;
    setRefused(null);
    leave = useBackToClose(() => leaveForm(() => show(null)));
    requestAnimationFrame(() => bringIntoView(root.querySelector(`.ai-${part}`), true));
  };
  onMount(() => {
    onCleanup(useBackToClose(() => leaveForm(props.onClose)));
    onCleanup(() => leave?.());
    onCleanup(keepFieldInView(root));
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !open()) return;
      e.preventDefault();
      leaveForm(() => show(null));
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
    root.focus({ preventScroll: true });
    // Whatever closed it, the next key goes to the chat (on a phone the keyboard would jump up).
    onCleanup(() => touchUi() || focusComposer());
    void refreshProviders();
    // A sign-in that was going on (the phone went to its browser and came back to a fresh app) is there again.
    if (keptSignIn(codexId())) show("chatgpt");
    void askClaude().then((i) => i.running && !open() && show("claude"), () => null);
  });

  /** This one answers from now on: straight into the chat. */
  const use: UseIt = async (p, model) => {
    const m = startModel(p, model);
    if (!m) return;
    setBusy(true);
    try {
      const ref: ModelRef = { provider: p.id, model: m.id };
      await api.setDefaultModel(ref);
      setState("server", "default_model", ref);
    } catch (e) {
      return toastError(e, "Could not use this AI");
    } finally {
      setBusy(false);
    }
    void api.completeSetup().catch(() => null);
    setAddress("");
    props.onClose();
  };
  const later = () => {
    lsSet(`tessera.setup-paused.${state.conn.serverId || "here"}`, true);
    props.onClose();
  };

  const signedIn = async () => {
    const p = codex();
    if (ready(p)) return use(p);
    // Signed in, but its models didn't come: it is asked for them again, and says so if they stay away.
    await refreshProviders(true);
    const q = codex();
    if (ready(q)) await use(q);
    else setRefused("Signed in, but OpenAI sent no models.");
    show(null);
  };
  /** Tessera never signs in to Claude: the person's own Claude Code does (older servers don't know the question). */
  const askClaude = async () => {
    const i = await api.claudeCodeStatus();
    if (i.installed) await refreshProviders();
    setClaudeInfo(i);
    return i;
  };

  const Toggle = (p: { part: Part; children: string }) => (
    <button type="button" class="btn" aria-expanded={open() === p.part} onClick={() => leaveForm(() => show(open() === p.part ? null : p.part))}>
      {open() === p.part ? "Close" : p.children}
    </button>
  );

  return (
    <div class="onboarding setup-wizard" ref={root} role="dialog" aria-modal="true" aria-labelledby="setup-title" tabIndex={-1}>
      <div class="onb-stage">
        <Backdrop />
        <div class="onb-card">
          <div class="onb-top">
            <Logo size={34} />
            <button type="button" class="btn btn-ghost setup-later" onClick={() => leaveForm(later)}>
              Not now
            </button>
          </div>
          <div class="onb-body">
            <h1 class="serif" id="setup-title">
              Connect an AI
            </h1>
            <p class="onb-lede">Tessera needs one to answer you. One is enough, and you can change it any time.</p>
            <div class="ai-ways">
              <Way
                id="chatgpt"
                title="ChatGPT"
                about="With your Plus or Pro plan"
                said={refused()}
                button={
                  <Show
                    when={ready(codex()) && open() !== "chatgpt"}
                    fallback={
                      <Show when={open() !== "chatgpt" || !signed()}>
                        <Toggle part="chatgpt">Sign in</Toggle>
                      </Show>
                    }
                  >
                    <button type="button" class="btn" disabled={busy()} onClick={() => void use(codex()!)}>
                      Use
                    </button>
                  </Show>
                }
              >
                <Show when={open() === "chatgpt"}>
                  <div class="ai-part">
                    <ChatGptSignIn provider={codexId()} onSigned={setSigned} onDone={() => void signedIn()} />
                  </div>
                </Show>
              </Way>
              <Way
                id="claude"
                title="Claude"
                about="With your Pro or Max plan"
                button={
                  <Show when={claudeReady()} fallback={<Toggle part="claude">{claudeSigned() ? "Use" : "Sign in"}</Toggle>}>
                    <button type="button" class="btn" disabled={busy()} onClick={() => void use(claude()!)}>
                      Use
                    </button>
                  </Show>
                }
              >
                <Show when={open() === "claude" && !claudeReady()}>
                  <div class="ai-part">
                    <ClaudeSignIn
                      onDone={(i) => {
                        setClaudeInfo(i);
                        if (claudeReady()) void use(claude()!);
                      }}
                    />
                    <Show when={ready(claude())}>
                      <button type="button" class="link-btn" onClick={() => void use(claude()!)}>
                        Use it with the API key
                      </button>
                    </Show>
                  </div>
                </Show>
              </Way>
              <Way id="key" title="API key" about="From OpenRouter, OpenAI, Anthropic or another service" button={<Toggle part="key">{state.providers.some(keyed) ? "Use" : "Enter key"}</Toggle>}>
                <Show when={open() === "key"}>
                  <KeyPart use={use} />
                </Show>
              </Way>
              <Way id="own" title="Your own computers" about="An AI at home, like Ollama or LM Studio. Private and free.">
                <OwnPart use={use} />
              </Way>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** An API key: the service is known by it, the key is tried before it is kept, then the model is chosen (it costs money). */
function KeyPart(props: { use: UseIt }) {
  const [service, setService] = createSignal(KEY_SERVICES[0].id);
  const [key, setKey] = createSignal("");
  holdUnsaved(() => !!key().trim());
  const [url, setUrl] = createSignal("");
  const [seen, setSeen] = createSignal(false);
  const [said, say] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const choice = (p: ProviderInfo) => ({ name: p.name, model: { provider: p.id, model: startModel(p).id } });
  // Left at the model and come back: the service is still connected, its key isn't asked for again.
  const held = state.providers.filter(keyed).at(-1);
  const [got, setGot] = createSignal<{ name: string; model: ModelRef } | null>(held ? choice(held) : null);
  const [picking, setPicking] = createSignal<HTMLElement | null>(null);
  const known = () => KEY_SERVICES.find((s) => s.id === service());
  let keyEl: HTMLInputElement | undefined;
  let urlEl: HTMLInputElement | undefined;
  const type = (v: string) => {
    setKey(v);
    say(null);
    const s = KEY_SERVICES.find((s) => s.sign.test(v.trim()));
    if (s) setService(s.id);
  };
  const provider = () => state.providers.find((p) => p.id === got()?.model.provider);
  const connect = async (e: Event) => {
    e.preventDefault();
    if (busy()) return;
    if (!known() && !url().trim()) return say("Type the address of the service."), urlEl?.focus();
    if (!key().trim()) return say("Paste your key here."), keyEl?.focus();
    say(null);
    setBusy(true);
    try {
      const r = await connectProvider({ address: known()?.address ?? url(), kind: known()?.kind, key: key() });
      if (r.result !== "connected" || !r.provider) return say(r.result === "silent" && known() ? unreachable(known()!.name) : r.message), keyEl?.focus();
      setKey("");
      const p = state.providers.find((x) => x.id === r.provider!.id) ?? r.provider;
      if (p.models.length > 1) setGot(choice(p));
      else await props.use(p);
    } catch (err) {
      say(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Show
      when={got()}
      fallback={
        <form class="ai-part" data-keep onSubmit={connect} novalidate>
          <label class="field">
            <span class="field-label">Service</span>
            <select class="input" value={service()} onChange={(e) => (setService(e.currentTarget.value), say(null))}>
              <For each={KEY_SERVICES}>{(s) => <option value={s.id}>{s.name}</option>}</For>
              <option value="other">Another service</option>
            </select>
          </label>
          <Show when={!known()}>
            <label class="field">
              <span class="field-label">Address</span>
              <input
                ref={urlEl}
                class="input mono"
                type="url"
                inputmode="url"
                placeholder="https://api.example.com/v1"
                value={url()}
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                enterkeyhint="next"
                onInput={(e) => (setUrl(e.currentTarget.value), say(null))}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || key()) return;
                  e.preventDefault();
                  keyEl?.focus();
                }}
              />
            </label>
          </Show>
          <div class="field">
            <label class="field-label" for="ai-key-field">
              Key
            </label>
            <div class="secret">
              <input
                ref={(el) => {
                  keyEl = el;
                  requestAnimationFrame(() => el.focus({ preventScroll: true }));
                }}
                id="ai-key-field"
                class="input mono"
                type={seen() ? "text" : "password"}
                value={key()}
                readOnly={busy()}
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                enterkeyhint="go"
                onInput={(e) => type(e.currentTarget.value)}
              />
              <button type="button" class="icon-btn" aria-label={seen() ? "Hide key" : "Show key"} onClick={() => setSeen(!seen())}>
                <Icon name={seen() ? "eyeOff" : "eye"} size={16} />
              </button>
            </div>
          </div>
          <Says>{said()}</Says>
          <div class="ai-act">
            <button type="submit" class="btn btn-primary" disabled={busy()}>
              <Show when={busy()}>
                <Spinner size={14} />
              </Show>
              {busy() ? "Connecting…" : "Connect"}
            </button>
            <Show when={known()}>
              {(s) => (
                <button type="button" class="link-btn" onClick={() => void openExternal(s().keys)}>
                  Get a key <Icon name="external" size={12} />
                </button>
              )}
            </Show>
          </div>
        </form>
      }
    >
      {(g) => (
        <div class="ai-part">
          <p class="ai-note">{g().name} is connected. Which model should answer?</p>
          <button
            type="button"
            class="input ai-model"
            aria-haspopup="menu"
            aria-expanded={!!picking()}
            aria-label={`Model: ${modelLabel(g().model)}`}
            onClick={(e) => setPicking(picking() ? null : e.currentTarget)}
          >
            <span>{modelLabel(g().model)}</span>
            <Icon name="chevronDown" size={14} />
          </button>
          <Show when={picking()}>
            <Popover anchor={picking()!} placement="bottom-start" onClose={() => setPicking(null)} class="pop-model" label="Model">
              <ModelMenu
                current={g().model}
                only={g().model.provider}
                scope="New chats"
                manage={false}
                onSelect={(m) => {
                  setPicking(null);
                  setGot({ name: g().name, model: m });
                }}
                onClose={() => setPicking(null)}
              />
            </Popover>
          </Show>
          <div class="ai-act">
            <button type="button" class="btn btn-primary" ref={(el) => requestAnimationFrame(() => el.focus({ preventScroll: true }))} onClick={() => provider() && void props.use(provider()!, g().model.model)}>
              Start
            </button>
            <button type="button" class="link-btn" onClick={() => setGot(null)}>
              Enter another key
            </button>
          </div>
        </div>
      )}
    </Show>
  );
}

/** An AI of one's own: its address right here, and what is found on the network. */
function OwnPart(props: { use: UseIt }) {
  const [key, setKey] = createSignal("");
  holdUnsaved(() => !!key().trim());
  const [asksKey, setAsksKey] = createSignal(false);
  const [said, say] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [looking, setLooking] = createSignal(true);
  let field!: HTMLInputElement;
  let keyEl: HTMLInputElement | undefined;
  const found = createMemo(() => state.providers.filter((p) => p.kind === "openai_chat" && ready(p) && !keyed(p) && ownComputer(p.base_url)));
  const look = async () => {
    setLooking(true);
    say(null);
    try {
      setState("providers", await call<ProviderInfo[]>({ method: "detect_local_models" }));
    } catch (e) {
      say(errorMessage(e));
    } finally {
      setLooking(false);
    }
  };
  // Like `tessera setup`: see what is there before asking anything.
  onMount(() => void look());
  const connect = async (at: string, by: string) => {
    if (busy()) return;
    say(null);
    setBusy(by);
    try {
      const r = await connectProvider({ address: at, key: by ? undefined : key() });
      if (r.result === "connected" && r.provider) return await props.use(state.providers.find((p) => p.id === r.provider!.id) ?? r.provider, r.model);
      if (r.result === "needs_key" && !by) setAsksKey(true);
      say(r.message);
      if (!by) (asksKey() ? keyEl : field)?.focus();
    } catch (e) {
      say(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const submit = (e: Event) => {
    e.preventDefault();
    if (!address().trim()) return say("Type an address like 192.168.1.20:11434."), field.focus();
    void connect(address(), "");
  };
  return (
    <div class="ai-part">
      <form class="ai-own-form" data-keep onSubmit={submit} novalidate>
        <div class="ai-address">
          <input
            ref={field}
            class="input mono"
            aria-label="Its address"
            aria-describedby="ai-own-says"
            aria-invalid={!!said() || undefined}
            type="url"
            inputmode="url"
            placeholder="192.168.1.20:11434"
            value={address()}
            readOnly={busy() !== null}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            enterkeyhint="go"
            onInput={(e) => {
              setAddress(e.currentTarget.value);
              setAsksKey(false);
              setKey("");
              say(null);
            }}
          />
          <button type="submit" class="btn" classList={{ "btn-primary": !!address().trim() }} disabled={busy() !== null}>
            <Show when={busy() === ""}>
              <Spinner size={14} />
            </Show>
            Connect
          </button>
        </div>
        <Show when={asksKey()}>
          <input
            ref={keyEl}
            class="input mono"
            type="password"
            aria-label="Its API key"
            placeholder="API key"
            value={key()}
            readOnly={busy() !== null}
            autocomplete="off"
            enterkeyhint="go"
            onInput={(e) => (setKey(e.currentTarget.value), say(null))}
          />
        </Show>
        <div class="onb-says ai-own-says" id="ai-own-says" role="status">
          <Switch>
            <Match when={said()}>{said()}</Match>
            <Match when={looking()}>
              <span class="ai-quiet">
                <Spinner size={12} /> Looking for one on your network…
              </span>
            </Match>
            <Match when={!found().length}>
              <span class="ai-quiet">
                None found on your network.
                <button type="button" class="link-btn" onClick={() => void look()}>
                  Look again
                </button>
              </span>
            </Match>
            <Match when={found().length}>
              <span class="ai-quiet">Found on your network:</span>
            </Match>
          </Switch>
        </div>
      </form>
      <Show when={found().length}>
        <ul class="ai-found">
          <For each={found()}>
            {(p) => (
              <li>
                <span class="grow">
                  {p.name} <span class="muted">{plural(p.models.length, "model", "models")}</span>
                </span>
                <button type="button" class="btn" disabled={busy() !== null} onClick={() => void connect(p.base_url, p.id)}>
                  <Show when={busy() === p.id}>
                    <Spinner size={14} />
                  </Show>
                  Use
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}
