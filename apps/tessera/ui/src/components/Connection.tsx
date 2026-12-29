import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { activeServer, connMark, retryNow, security, statusText } from "../lib/app";
import { backend } from "../lib/backend";
import { state } from "../lib/store";
import { offlineLate, openSettings } from "../lib/ui";
import { awayFor } from "../lib/updateState";
import { onDemand, updatedBuild } from "../lib/onDemand";
import type { Conn } from "./ConnectionDetails";
import { Icon, Logo, Spinner } from "./icons";

/**
 * All that a start with a working server never shows. It comes once the app is at rest, because it is wanted when
 * there may be nothing to fetch it over: until it is here, the short line and the way to try again stand alone.
 */
export const connectionParts = onDemand(() => import("./ConnectionDetails"));
/** The same for the page that connects, once the server answers at all. Many browsers never ask again for a file they once
 * couldn't get, and other parts need some of this one too (sending does). What an earlier start left here needs no server. */
async function fetchDetails() {
  if (connectionParts.get() || connectionParts.error()) return; // asked for already
  const own = performance.getEntriesByName(import.meta.url)[0] as PerformanceResourceTiming | undefined;
  if (own?.transferSize === 0 || (await updatedBuild()) !== "unknown") void connectionParts.load();
}

const hostOf = (url: string | null | undefined) => {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** What the last attempt failed with. It stays while the next one runs: what is said doesn't change back and forth. */
const failure = createMemo((was: string) => (state.conn.state === "connecting" ? was : state.conn.error ?? ""), "", { equals: false });
/** Waiting or trying again won't help. What is wrong, and what to do, is said by ./ConnectionDetails.tsx. */
const stuck = () => !awayFor() && /pair again|turned off on this server|too old|only accepts end-to-end|key doesn't match|server key is corrupt/i.test(failure());
const needsRepair = () => /pair again/i.test(state.conn.error ?? "");

/** An attempt can fail faster than the eye: that it was made is seen all the same. */
const [asked, setAsked] = createSignal(false);
let askedTimer: ReturnType<typeof setTimeout> | undefined;
function tryNow() {
  setAsked(true);
  clearTimeout(askedTimer);
  askedTimer = setTimeout(setAsked, 1000, false);
  void retryNow();
}
const conn: Conn = { failure, asked: () => asked() || state.conn.state === "connecting", tryNow };

/** Dot + server name; opens connection details. */
export function ConnectionBadge(props: { compact?: boolean; summary?: boolean }) {
  const [anchor, setAnchor] = createSignal<HTMLElement | null>(null);
  const server = activeServer;
  const sub = () => {
    if (state.conn.state !== "connected") return statusText();
    const sec = security();
    if (sec === "e2e") return "End-to-end encrypted";
    if (sec === "plain-remote") return "Not encrypted end-to-end";
    if (backend.sameOrigin) return state.server?.version ? `Connected · v${state.server.version}` : "Connected";
    return hostOf(state.conn.endpoint);
  };
  const name = () => (backend.sameOrigin ? state.server?.name : undefined) ?? server()?.name ?? state.server?.name ?? "Tessera";
  const short = () => props.summary && security() !== "plain-remote" && !needsRepair();
  return (
    <>
      <button
        type="button"
        class="conn-badge"
        classList={{ compact: !!props.compact, warn: security() === "plain-remote" || needsRepair() }}
        data-state={connMark()}
        aria-label={`${statusText()}${server() ? ` to ${server()!.name}` : ""}`}
        data-tip={props.compact || short() ? `${name()} · ${sub()}` : undefined}
        onClick={({ currentTarget: el }) => void connectionParts.load().then(() => setAnchor(anchor() ? null : el))}
      >
        <span class="conn-dot" />
        <Show when={short()}><span class="conn-summary">{statusText()}</span></Show>
        <Show when={!props.compact && !short()}>
          <span class="conn-text">
            <span class="conn-name">{name()}</span>
            <span class="conn-sub">
              <Show when={security() === "e2e"}>
                <Icon name="lock" size={11} class="conn-lock" />
              </Show>
              <Show when={security() === "plain-remote"}>
                <Icon name="lockOpen" size={11} />
              </Show>
              {sub()}
            </span>
          </span>
        </Show>
      </button>
      <Show when={anchor() && connectionParts.get()}>{(m) => m().Details({ conn, anchor: anchor()!, onClose: () => setAnchor(null), placement: "top-start" })}</Show>
    </>
  );
}

/**
 * "Offline", said once and in the bar's own space: the top bar, on a phone the tile's header. It keeps trying by
 * itself; a press tries at once, and shows what only this device has. Where the person has to do something, it opens
 * the details.
 */
export function Offline() {
  const [anchor, setAnchor] = createSignal<HTMLElement | null>(null);
  const press = (el: HTMLElement) => {
    // The server is away to come back as a new version: there it says how far it is.
    if (awayFor()) return openSettings("updates");
    if (!stuck()) tryNow();
    void connectionParts.load().then(async (m) => setAnchor(anchor() || (!stuck() && !(await m?.anyHere())) ? null : el));
  };
  return (
    <Show when={offlineLate()}>
      <button type="button" class="offline" classList={{ warn: stuck() }} data-tip={awayFor() ? `Starting again as ${awayFor()}` : stuck() ? connectionParts.get()?.trouble(failure())[0] : "Try now"} onClick={(e) => press(e.currentTarget)}>
        <span role="status">{awayFor() ? "Updating" : stuck() ? "Can't connect" : asked() ? "Connecting…" : "Offline"}</span>
      </button>
      <Show when={anchor() && connectionParts.get()}>{(m) => {
        const at = { conn, anchor: anchor()!, onClose: () => setAnchor(null), placement: "bottom-end" as const };
        return <Show when={stuck()} fallback={m().OnlyHere(at)}>{m().Details(at)}</Show>;
      }}</Show>
    </Show>
  );
}

/** Full-screen splash until the first successful connection. */
export function ConnectScreen() {
  // Once it failed, that stays while it tries again. Another server starts afresh.
  const offline = createMemo((was: { id?: string; failed: boolean }) => {
    const id = activeServer()?.id;
    return { id, failed: !awayFor() && (state.conn.state === "offline" || (was.id === id && was.failed)) };
  }, { failed: false });
  const failed = () => offline().failed;
  // In the apps the files are on the device. In a browser it is asked for again only when waiting won't help (then the
  // server has answered). Until it was asked for once, each attempt that fails is a reason to look for the server.
  const wanted = createMemo(() => (stuck() || backend.kind === "tauri" ? 2 : failed()));
  createEffect(() => { if (wanted() === 2) void connectionParts.load(); else if (wanted() && state.conn.state === "offline") void fetchDetails(); });
  const late = setTimeout(fetchDetails, 1500);
  // The mark stands where the page's own one stood (index.html), so it seems to be one all the way. What is said comes
  // under it once connecting takes longer than a moment: who is through by then never sees a connecting page flash by.
  const [slow, setSlow] = createSignal(false);
  const moment = setTimeout(setSlow, 400, true);
  onCleanup(() => [moment, late].forEach(clearTimeout));
  return (
    <div class="connect-screen opening">
      <div class="connect-mark"><Logo size={48} /></div>
      <div class="connect-card" classList={{ later: !slow() && !failed() && !awayFor() }}>
        <h1 class="serif">{awayFor() ? "Tessera is updating" : failed() ? connectionParts.get()?.trouble(failure())[0] ?? (stuck() ? "Can't connect" : "Can't reach your server") : `Connecting to ${activeServer()?.name ?? "Tessera"}`}</h1>
        <Show when={awayFor()}><p class="muted">Starting again as {awayFor()}…</p></Show>
        <Show when={connectionParts.get()} fallback={
          <div class="connect-actions">
            <Show when={failed()} fallback={<Spinner size={18} />}>
              <button type="button" class="btn btn-primary" onClick={tryNow}>Retry now</button>
            </Show>
          </div>
        }>{(m) => m().ConnectMore({ conn, failed })}</Show>
      </div>
    </div>
  );
}
