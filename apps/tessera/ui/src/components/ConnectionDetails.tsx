// What a press on the connection opens: how it is protected, what is wrong with it, and what waits on this device for it.
// Loaded once the app has settled (it is wanted when there is no connection to load it over).
import { For, Match, Show, Switch, createResource, createSignal, onCleanup } from "solid-js";
import { activeServer, connMark, isLocalEndpoint, security, statusText, switchServer } from "../lib/app";
import { backend } from "../lib/backend";
import { counted, onlyHere, type Words } from "../lib/onlyHere";
import { pairAgain } from "../lib/savedServers";
import { localServerRecovery, localServerResume, onLocalServerRecovery } from "../lib/native";
import { openNote } from "../lib/notes";
import { state } from "../lib/store";
import { offlineLate, openSettings } from "../lib/ui";
import { awayFor } from "../lib/updateState";
import { openExternal } from "../lib/util";
import { openSession } from "../lib/workspace";
import { Icon, Spinner } from "./icons";
import { Popover } from "./primitives";
import "../styles/only-here.css";

/** What ./Connection.tsx knows of it: how the last attempt failed, whether one runs, and a way to try now. */
export interface Conn { failure: () => string; asked: () => boolean; tryNow: () => void }

/** What can be wrong, and what to do about it. */
const ISSUES = {
  "browser-off": ["Browser access is off", "On a paired device, turn on web browser access in Settings → Connection."],
  "old-server": ["This server needs an update", "Update Tessera on the computer running the server, then reconnect."],
  app: ["Use a current Tessera app", "This connection needs Tessera's encryption. Open the latest app on this device."],
  key: ["The saved server key doesn't match", "This may not be your server. Check the address and get a new pairing code directly from your server before pairing again."],
  pairing: ["This device needs to pair again", "Get a new pairing code from your server or another paired device."],
  offline: ["You're offline"],
  network: ["Can't reach your server", "Check that the server is running and this device is on a network that can reach it."],
};

// Use the transport's explicit diagnoses. A timed-out connection doesn't prove a bad pairing or an old version.
function issue(text: string): keyof typeof ISSUES {
  const repair = /pair again/i.test(text);
  // "Open Tessera in a web browser" was turned off on the server (a browser at `/web/`): said as it is.
  if (/turned off on this server/i.test(text)) return "browser-off";
  if (/server is too old for end-to-end encryption/i.test(text)) return "old-server";
  if (/app is too old|only accepts end-to-end encrypted connections/i.test(text) && (backend.sameOrigin || !repair)) return "app";
  if (/key doesn't match|saved server key is corrupt/i.test(text)) return "key";
  if (repair) return "pairing";
  return navigator.onLine === false ? "offline" : "network";
}
/** What is wrong, and what to do about it. */
export const trouble = (text: string) => ISSUES[issue(text)];

function FixConnection(props: { conn: Conn; primary?: boolean; onAction?: () => void }) {
  const what = () => issue(props.conn.failure());
  const button = () => props.primary ? "btn btn-primary" : "btn btn-sm";
  return <Switch>
    <Match when={what() === "key" || what() === "pairing"}>
      <button type="button" class={button()} onClick={() => { props.onAction?.(); void pairAgain(); }}>Pair again</button>
    </Match>
    <Match when={what() === "app"}>
      <button type="button" class={button()} onClick={() => void openExternal(`${__TESSERA_REPO__}/releases/latest`)}>Get the latest app</button>
    </Match>
    <Match when={what() === "old-server"}>
      <button type="button" class={button()} onClick={() => void openExternal(`${__TESSERA_REPO__}#install`)}>Server update instructions</button>
    </Match>
    <Match when={what() === "network" || what() === "offline"}>
      <button type="button" class={button()} onClick={props.conn.tryNow}>
        <Show when={props.conn.asked()} fallback={<Icon name="refresh" size={14} />}><Spinner size={14} /></Show>
        Retry now
      </button>
    </Match>
  </Switch>;
}

/** One line on how the connection is protected. */
export function SecurityNote(props: { onClose?: () => void; compact?: boolean }) {
  return (
    <Switch2
      value={security()}
      e2e={
        <div class="sec-note ok">
          <Icon name="lock" size={15} />
          <div>
            <div class="sec-title">End-to-end encrypted</div>
            <Show when={activeServer()?.fingerprint}>
              <div class="sec-sub">
                Server key <span class="mono">{activeServer()!.fingerprint}</span>
              </div>
            </Show>
          </div>
        </div>
      }
      plain={(remote) => (
        <div class="sec-note" classList={{ warn: remote }}>
          <Icon name={remote ? "shieldAlert" : "lockOpen"} size={15} />
          <div class="grow">
            <div class="sec-title">Not end-to-end encrypted</div>
            <div class="sec-sub">
              {remote
                ? "This connection crosses the internet without Tessera's own encryption. Pair again to turn it on."
                : "This device was paired before encryption existed. Pair again to turn it on."}
            </div>
          </div>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              props.onClose?.();
              void pairAgain();
            }}
          >
            Pair again
          </button>
        </div>
      )}
      browser={
        <div class="sec-note subtle">
          <Icon name="globe" size={15} />
          <div>
            <div class="sec-title">Browser session</div>
            <div class="sec-sub">
              Not end-to-end encrypted{location.protocol === "https:" ? ", protected by HTTPS" : ""}. The desktop and Android apps encrypt end to end.
            </div>
          </div>
        </div>
      }
    />
  );
}

function Switch2(props: {
  value: ReturnType<typeof security>;
  e2e: import("solid-js").JSX.Element;
  plain: (remote: boolean) => import("solid-js").JSX.Element;
  browser: import("solid-js").JSX.Element;
}) {
  return (
    <>
      <Show when={props.value === "e2e"}>{props.e2e}</Show>
      <Show when={props.value === "plain-local" || props.value === "plain-remote"}>{props.plain(props.value === "plain-remote")}</Show>
      <Show when={props.value === "browser"}>{props.browser}</Show>
    </>
  );
}

interface Opened { conn: Conn; anchor: HTMLElement; onClose: () => void; placement: "top-start" | "bottom-end" }

export function Details(props: Opened) {
  const others = () => (state.config?.servers ?? []).filter((s) => s.id !== activeServer()?.id);
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} placement={props.placement} class="conn-pop" label="Connection"><div class="conn-details">
      <div class="conn-details-head">
        <span class="conn-dot" data-state={connMark()} />
        <div class="grow">
          <div class="strong ellipsis">{activeServer()?.name ?? "Tessera"}</div>
          <div class="muted small">
            {statusText()}
            <Show when={state.server?.version}> · Tessera {state.server!.version}</Show>
          </div>
        </div>
      </div>
      <SecurityNote onClose={props.onClose} />
      <Show when={activeServer() && !backend.sameOrigin}>
        <ul class="endpoint-list">
          <For each={activeServer()!.endpoints}>
            {(ep) => (
              <li classList={{ active: ep === state.conn.endpoint }}>
                <Icon name={isLocalEndpoint(ep) ? "home" : "cloud"} size={13} />
                <span class="grow ellipsis">{ep}</span>
                <Show when={ep === state.conn.endpoint} fallback={<span class="ep-kind">{isLocalEndpoint(ep) ? "Home" : "Remote"}</span>}>
                  <span class="badge badge-accent">in use</span>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={offlineLate() && !awayFor()}>
        <p class="conn-error">{trouble(props.conn.failure()).join(". ")}</p>
      </Show>
      <div class="conn-actions">
        <Show when={offlineLate() && !awayFor()}><FixConnection conn={props.conn} onAction={props.onClose} /></Show>
        <button
          type="button"
          class="btn btn-sm btn-ghost"
          onClick={() => {
            props.onClose();
            openSettings("connection");
          }}
        >
          <Icon name="server" size={14} /> Manage
        </button>
      </div>
      <Show when={others().length}>
        <div class="menu-heading">Switch to</div>
        <For each={others()}>
          {(s) => (
            <button
              type="button"
              class="menu-item"
              onClick={() => {
                props.onClose();
                void switchServer(s.id);
              }}
            >
              <span class="menu-icon">
                <Icon name="server" size={15} />
              </span>
              <span class="menu-text">
                <span class="menu-label">{s.name}</span>
                <span class="menu-desc">{s.endpoints[0]}</span>
              </span>
            </button>
          )}
        </For>
      </Show>
    </div></Popover>
  );
}

const here = () => onlyHere(activeServer()?.id).catch((): Words[] => []);
export const anyHere = async () => (await here()).length > 0;
/** What waits here, asked again with every try to connect. */
const waiting = () => createResource(() => [state.conn.state], here)[0];

/** Opened without a connection: that what was written is safe, and what becomes of it. */
function Waits() {
  const list = waiting();
  return (
    <Show when={list.latest?.length}>
      <p>{counted(list.latest!)} {list.latest!.length > 1 ? "wait on this device. They go out by themselves." : "waits on this device. It goes out by itself."}</p>
    </Show>
  );
}

/** Under "Offline": what only this device has. */
export function OnlyHere(props: Opened) {
  const list = waiting();
  const open = (w: Words) => {
    props.onClose();
    void (w.kind === "note" ? openNote(w.id!) : openSession(w.id!));
  };
  return (
    <Show when={list.latest?.length}>
      <Popover anchor={props.anchor} onClose={props.onClose} placement={props.placement} class="conn-pop" label="Only on this device">
        <section class="conn-details only-here">
          <header>
            <span>Only on this device</span>
            <FixConnection conn={props.conn} />
          </header>
          <ul>
            <For each={list.latest}>
              {(w) => (
                <li>
                  <button type="button" disabled={!w.id} onClick={() => open(w)}>
                    <b>{w.where}</b>
                    <Show when={!w.hidden}><p>{w.text}</p></Show>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Popover>
    </Show>
  );
}

/** Under the title of the screen without a connection. */
export function ConnectMore(props: { conn: Conn; failed: () => boolean }) {
  // The server on this computer didn't start again (desktop app): why, where its log is, and a way to try again.
  const [recovery, setRecovery] = createSignal<string | null>(null);
  const [resuming, setResuming] = createSignal(false);
  let stop: (() => void) | undefined;
  let gone = false;
  void onLocalServerRecovery(setRecovery).then((f) => (gone ? f() : (stop = f)));
  void localServerRecovery()
    .then((why) => setRecovery(why ?? null))
    .catch(() => {});
  onCleanup(() => {
    gone = true;
    stop?.();
  });
  const resume = async () => {
    setResuming(true);
    try {
      await localServerResume();
      setRecovery(null);
    } catch (e) {
      setRecovery(String((e as { message?: string })?.message ?? e));
    } finally {
      setResuming(false);
    }
  };
  return (
    <>
      <Show when={activeServer() && !backend.sameOrigin && !awayFor()}>
        <ul class="endpoint-list">
          <For each={activeServer()!.endpoints}>
            {(ep) => (
              <li>
                <Icon name={isLocalEndpoint(ep) ? "home" : "cloud"} size={13} />
                <span class="grow ellipsis">{ep}</span>
                <span class="ep-kind">{isLocalEndpoint(ep) ? "Home" : "Remote"}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={recovery()}>
        <div class="connect-recovery" role="alert">
          <p class="conn-error">{recovery()}</p>
          <button type="button" class="btn btn-primary" disabled={resuming()} onClick={() => void resume()}>
            <Show when={resuming()} fallback={<Icon name="refresh" size={16} />}>
              <Spinner size={14} />
            </Show>
            Start it again
          </button>
        </div>
      </Show>
      <Show when={props.failed() && !recovery()}>
        <Show when={trouble(props.conn.failure())[1]}><p class="conn-error">{trouble(props.conn.failure())[1]}</p></Show>
        <Waits />
        <Show when={state.conn.error}>
          <details class="small muted"><summary>Details</summary><p class="conn-error">{state.conn.error}</p></details>
        </Show>
      </Show>
      <div class="connect-actions">
        <Show when={props.failed() || recovery()} fallback={<Spinner size={18} />}>
          <Show when={!recovery()}><FixConnection conn={props.conn} primary /></Show>
          <Show when={!backend.sameOrigin}>
            <button type="button" class="btn btn-ghost" onClick={() => openSettings("connection")}>
              <Icon name="server" size={16} /> Saved servers
            </button>
          </Show>
        </Show>
      </div>
    </>
  );
}
