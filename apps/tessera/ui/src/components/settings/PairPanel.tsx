// Adding a device: a one-time pairing code and its QR code (Settings → Devices).
import { Match, Show, Switch, createEffect, createResource, createSignal, on, onCleanup } from "solid-js";
import type { PairingCode } from "../../proto/PairingCode";
import type { SetupStatus } from "../../proto/SetupStatus";
import { letIn, onItsComputer, windowsServer } from "../../lib/door";
import { onMachinesChanged } from "../../lib/machines";
import { REPO_URL } from "../../lib/repo";
import { api, state } from "../../lib/store";
import { toast, toastError } from "../../lib/ui";
import { copyText, openExternal } from "../../lib/util";
import { Icon, Spinner } from "../icons";
import { QrCode } from "../QrCode";
import { Card } from "./kit";

/** Where the apps are, to read off this screen, and the phone's own, to scan. */
const APPS_URL = `${REPO_URL}/releases/latest`;
const PHONE_APP_URL = `${APPS_URL}/download/tessera-android-arm64.apk`;

/** A one-time pairing code, with its QR code (the link only ever appears here). */
export function PairPanel(props: { onDone: () => void }) {
  const [code, setCode] = createSignal<PairingCode | null>(null);
  const [issuedAt, setIssuedAt] = createSignal(0);
  const [busy, setBusy] = createSignal(true);
  const [now, setNow] = createSignal(Date.now());
  /** The square code is the app's download, not the pairing one. */
  const [getApp, setGetApp] = createSignal(false);
  /** Who came in with this code. */
  const [joined, setJoined] = createSignal<string | null>(null);
  // The countdown ticks only while a code is showing and still valid.
  let t: ReturnType<typeof setInterval> | undefined;
  createEffect(() => {
    const c = code();
    clearInterval(t);
    t = undefined;
    setNow(Date.now());
    if (c && c.expires_at > Date.now())
      t = setInterval(() => {
        setNow(Date.now());
        if (Date.now() >= c.expires_at) clearInterval(t);
      }, 1000);
  });
  onCleanup(() => clearInterval(t));
  const remaining = () => (code() ? Math.max(0, code()!.expires_at - now()) : 0);
  const total = () => (code() ? Math.max(60_000, code()!.expires_at - issuedAt()) : 600_000);

  // null: a server that doesn't say; it gets the benefit of the doubt.
  const [own, { mutate: setOwn, refetch }] = createResource(() => api.setupStatus().catch(() => null));
  /** Nobody else can get in: a code would lead nowhere, so there is none. */
  const shut = (st: SetupStatus | null | undefined) => !!st?.bind && !st.lan && !st.remote && onItsComputer();
  /** This computer has no network a phone could find it on. */
  const offline = () => !!code() && !code()!.link && onItsComputer();

  let known: Set<string> | undefined;
  const pair = async () => {
    setBusy(true);
    try {
      known ??= new Set((await api.listDevices()).map((d) => d.id));
      const c = await api.createPairing();
      setIssuedAt(Date.now());
      setCode(c);
    } catch (e) {
      toastError(e, "Could not create a pairing code");
    } finally {
      setBusy(false);
    }
  };
  createEffect(on(() => [own.loading, own.latest] as const, ([loading, st]) => {
    if (loading || code() || joined()) return;
    if (shut(st)) setBusy(false);
    else void pair();
  }));
  const open = async () => {
    setBusy(true);
    try {
      setOwn(await letIn(true, own.latest!));
    } catch (e) {
      toastError(e, "Couldn't let other devices in");
    }
    setBusy(false);
  };
  // Tessera was started again by hand: go on where this stopped.
  createEffect(on(() => state.conn.state, (s) => { if (s === "connected" && shut(own.latest)) void refetch(); }, { defer: true }));
  // The code was used: a device is there that wasn't. Whoever it is gets named, whatever it calls itself.
  onCleanup(onMachinesChanged(async () => {
    if (!known || !code()) return;
    const list = await api.listDevices().catch(() => []);
    const come = list.find((d) => !known!.has(d.id));
    if (!come) return;
    setCode(null);
    setJoined(come.name);
  }));
  const pretty = (c: string) => (/^\d{4}-\d{4}$/.test(c) ? c.replace("-", " ") : c.replace(/^(\d{3})(\d{3})$/, "$1 $2"));

  return (
    <Card class="pair-card">
      <Switch fallback={
        <Show when={!busy() || code()} fallback={<Spinner size={16} />}>
          <div class="pair-cta">
            <div>
              <div class="setting-title">{code() ? "This code expired" : "Get a one-time code"}</div>
              <div class="setting-help">Enter the code in Tessera on the device you're connecting.</div>
            </div>
            <button type="button" class="btn btn-primary" disabled={busy()} onClick={pair}>
              <Show when={busy()} fallback={<Icon name="plus" size={15} />}>
                <Spinner size={14} />
              </Show>
              {code() ? "New code" : "Get a code"}
            </button>
          </div>
        </Show>
      }>
        <Match when={joined()}>
          <div class="pair-cta pair-joined" role="status">
            <div class="setting-title"><Icon name="check" size={16} /> {joined()} connected</div>
            <button type="button" class="btn btn-primary" onClick={() => props.onDone()}>Done</button>
          </div>
        </Match>
        <Match when={shut(own.latest)}>
          <div class="pair-cta pair-shut" role="status">
            <div>
              <div class="setting-title">Only this computer can reach Tessera so far</div>
              <div class="setting-help">
                {own.latest!.restart_needed ? "Stop Tessera and start it again, then come back here." : "Phones and computers on your network could then connect, each with a code from you."}
              </div>
            </div>
            <Show when={!own.latest!.restart_needed}>
              <button type="button" class="btn btn-primary" disabled={busy()} onClick={() => void open()}>
                <Show when={busy()}><Spinner size={14} /></Show>
                Let other devices in
              </button>
            </Show>
          </div>
        </Match>
        <Match when={offline()}>
          <div class="pair-cta pair-offline" role="status">
            <div>
              <div class="setting-title">This computer isn't on a network</div>
              <div class="setting-help">Connect it to the Wi-Fi your phone uses.</div>
            </div>
            <button type="button" class="btn btn-primary" disabled={busy()} onClick={pair}>Try again</button>
          </div>
        </Match>
        <Match when={code() && remaining() > 0}>
        <div class="pair-layout" classList={{ "has-qr": getApp() || !!code()!.link }}>
          {/* The link carries proxy headers and a live code: it is only ever shown here, as a QR code. */}
          <Show when={getApp() || code()!.link}>
            <figure class="pair-qr">
              <Show when={getApp()} fallback={<QrCode value={code()!.link!} size={232} label="Pairing QR code" />}>
                <QrCode value={PHONE_APP_URL} size={232} label="Download QR code" />
              </Show>
              <figcaption>
                <Icon name="phone" size={14} /> {getApp() ? "Scan with the phone's camera" : "Scan with the Tessera app on your phone"}
              </figcaption>
            </figure>
          </Show>
          <Show when={!getApp()} fallback={
            <div class="pair-code pair-get">
              <div class="setting-title">Put the app on the phone</div>
              <div class="muted small center-text">Open what it downloads and choose Install.</div>
              <button type="button" class="btn btn-primary" onClick={() => setGetApp(false)}>It is installed</button>
              <div class="muted small center-text">
                For a computer:{" "}
                <button type="button" class="link-btn" onClick={() => void openExternal(APPS_URL)}>
                  {APPS_URL.replace(/^https:\/\//, "")}
                </button>
              </div>
            </div>
          }>
          <div class="pair-code">
            <div class="muted small center-text">{code()!.link ? "Or enter this code on the other device" : "Enter this code on the other device"}</div>
            <div class="code-big mono" aria-live="polite">
              {pretty(code()!.code)}
            </div>
            <div class="pair-expires muted small tabular">
              Works once. Expires in {Math.floor(remaining() / 60000)}:{String(Math.floor((remaining() % 60000) / 1000)).padStart(2, "0")}
            </div>
            <div class="pair-expiry">
              <span style={{ transform: `scaleX(${Math.min(1, remaining() / total())})` }} />
            </div>
            <div class="pair-copies">
              <button
                type="button"
                class="link-btn pair-copy-code"
                onClick={async () => {
                  if (await copyText(code()!.code)) toast({ level: "success", message: "Code copied", timeout: 1800 });
                }}
              >
                <Icon name="copy" size={13} /> Copy code
              </button>
              {/* For a computer without a camera: the whole link, to paste in its Tessera app. */}
              <Show when={code()!.link}>
                <button
                  type="button"
                  class="link-btn pair-copy-link"
                  onClick={async () => {
                    if (await copyText(code()!.link!)) toast({ level: "success", message: "Pairing link copied. Keep it private and paste it only into Tessera.", timeout: 3500 });
                  }}
                >
                  <Icon name="link" size={13} /> Copy pairing link
                </button>
              </Show>
            </div>
            <Show when={code()!.fingerprint}>
              <details class="pair-key">
                <summary>
                  Server key <Icon name="chevronRight" size={12} />
                </summary>
                <span class="mono fp">{code()!.fingerprint}</span>
                <p>The new device shows the same one under Settings → Connection. Then nobody is in between.</p>
              </details>
            </Show>
          </div>
          </Show>
        </div>
        <Show when={!getApp()}>
          <p class="pair-access setting-help">The new device can use your shared chats and settings. Give the code only to your own device.</p>
          <Show when={windowsServer(own.latest) && own.latest?.lan}>
            <p class="setting-help">If Windows asks about Tessera, tick <b>Private networks</b> and choose <b>Allow</b>.</p>
          </Show>
          <p class="pair-app muted small">
            <button type="button" class="link-btn" onClick={() => setGetApp(true)}>No app on it yet?</button>
          </p>
        </Show>
        </Match>
      </Switch>
    </Card>
  );
}
