// Settings → Updates: which version runs, whether a newer one is there, and one button that brings it everywhere.
// It stays one card while it works: the button's place shows how far it is, so nothing on the page moves. What runs
// where is listed only when there is more than this server and this app; then the two switches.
// What it says is worked out in lib/updateView.ts, what a press does in lib/updates.ts.
import { For, Match, Show, Switch, createEffect, createMemo, createResource, createSignal, onCleanup, onMount } from "solid-js";
import "../../styles/updates.css";
import { webAccess } from "../../lib/backend";
import { clientOf, computerName, computers as entries } from "../../lib/deviceCatalog";
import { onMachinesChanged } from "../../lib/machines";
import { INSTALL_COMMAND, INSTALL_COMMAND_WINDOWS } from "../../lib/repo";
import { clock } from "../../lib/sharedClock";
import { retryNow } from "../../lib/app";
import { api, state } from "../../lib/store";
import { toastError } from "../../lib/ui";
import { awayFor } from "../../lib/updateState";
import {
  app, appStep, checkUpdates, checking, computersNext, failure, lookIfStale, refreshUpdates, setUpdates, startAppOnly, startUpdate, status,
  tooOld, updateComputer, updateSeen, updateView, updating,
} from "../../lib/updates";
import { appBehind, computerSays, newer } from "../../lib/updateView";
import { isTauri, openExternal } from "../../lib/util";
import type { ComputerUpdate } from "../../proto/ComputerUpdate";
import type { ReleaseInfo } from "../../proto/ReleaseInfo";
import { Spinner } from "../icons";
import { CopyButton } from "../primitives";
import { Advanced, Card, LoadingBlock, NotConnected, Row, Scope, SwitchRow, pageWaitsFor } from "./kit";

/** Lines of news on the page; the rest is on the version's own page. */
const LINES = 5;

export function UpdatesTab() {
  const known = () => !!status() || tooOld() || !!awayFor() || updateView().face === "late";
  pageWaitsFor(() => state.ready && !known() && !failure());
  onMount(lookIfStale);
  createEffect(() => status()?.latest && updateSeen());
  return (
    <Show when={known()} fallback={
      <Show when={state.conn.state === "connected"} fallback={<NotConnected />}>
        <LoadingBlock error={failure() || undefined} />
        <Show when={failure()}><div class="update-retry"><button type="button" class="btn" onClick={() => void refreshUpdates()}>Try again</button></div></Show>
      </Show>
    }>
      <div class="stack updates" id="app-versions" data-setting-anchor tabIndex={-1} role="group" aria-label="Updates">
        <Show when={!tooOld()} fallback={<TooOld />}><Main /></Show>
        <Where />
        <Show when={status()}><Switches /></Show>
      </div>
    </Show>
  );
}

/** The one thing to run by hand, ready to be copied. */
function Command(props: { text: string }) {
  return (
    <div class="cmd-line">
      <code>{props.text}</code>
      <CopyButton label="Copy the command" text={() => props.text} />
    </div>
  );
}

function News(props: { release: ReleaseInfo; link?: string }) {
  return (
    <div class="update-news">
      <Show when={props.release.notes.length}>
        <ul><For each={props.release.notes.slice(0, LINES)}>{(line) => <li>{line}</li>}</For></ul>
      </Show>
      <button type="button" class="link-btn" onClick={() => void openExternal(props.release.page)}>{props.link ?? "All changes"}</button>
    </div>
  );
}

function Main() {
  let title!: HTMLHeadingElement;
  const v = updateView;
  const connected = () => state.conn.state === "connected";
  /** The button goes as it is pressed: the keys stay on what it began. */
  const press = () => {
    title.focus({ preventScroll: true });
    void startUpdate();
  };
  // Done there by hand, the new version only has to start. Nobody tells the server: it looks when it is asked.
  const byHand = createMemo(() => connected() && v().face === "by_hand");
  createEffect(() => {
    if (!byHand()) return;
    void refreshUpdates();
    const timer = setInterval(() => void refreshUpdates(), 10_000);
    onCleanup(() => clearInterval(timer));
  });
  const way = () => (status()?.way.type === "by_hand" ? (status()!.way as Extract<NonNullable<ReturnType<typeof status>>["way"], { type: "by_hand" }>) : null);
  return (
    <section class="card update-card" data-face={v().face}>
      <div class="update-head">
        <div class="update-text" role="status">
          <h4 class="update-title" ref={title} tabIndex={-1}>{v().title}</h4>
          <p class="update-line">
            {checking() ? "Looking…" : v().line}
            <Show when={v().face === "current" || v().face === "done"}>
              {" "}<button type="button" class="link-btn update-check" aria-disabled={!connected() || checking()} onClick={() => connected() && void checkUpdates()}>Check now</button>
            </Show>
          </p>
        </div>
        {/* What to press, or how far it is. (Nothing to press: no room kept for it.) */}
        <Show when={v().press || ["running", "late", "unknown", "failed"].includes(v().face)}><div class="update-go">
          <Switch>
            <Match when={v().face === "running"}>
              <div class="update-track" role="progressbar" aria-label={v().title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={v().percent} aria-valuetext={v().percent === undefined ? v().line : undefined}>
                {/* (Each step has a bar of its own, and so has its first number: it never slides back.) */}
                <For each={[`${v().line} ${v().percent === undefined}`]}>{() => <i style={{ transform: `scaleX(${(v().percent ?? 100) / 100})` }} />}</For>
              </div>
              <span class="update-far"><Show when={v().percent !== undefined} fallback={<Spinner size={16} />}>{v().percent}%</Show></span>
            </Match>
            <Match when={v().press}>
              <button type="button" class="btn btn-primary" disabled={!connected()} onClick={press}>{v().face === "failed" ? "Try again" : "Update"}</button>
            </Match>
            <Match when={v().face === "late"}>
              <Show when={!connected()}><button type="button" class="btn" onClick={() => void retryNow()}>Try to connect</button></Show>
            </Match>
            <Match when={true}>
              <button type="button" class="btn" disabled={!connected() || checking()} onClick={() => void checkUpdates()}>
                {v().face === "unknown" && status()?.problem ? "Try again" : "Check now"}
              </button>
            </Match>
          </Switch>
        </div></Show>
      </div>
      <Show when={v().elsewhere}><div class="update-hand"><p>Press Update in the Tessera app on your phone or computer.</p></div></Show>
      <Show when={v().face === "by_hand" && way()}>{(w) => (
        <div class="update-hand">
          <p>{w().why}</p>
          <Show when={w().command}>{(c) => <Command text={c()} />}</Show>
        </div>
      )}</Show>
      <Show when={v().release}>{(r) => (
        <Show when={v().face !== "current" && v().face !== "unknown"} fallback={<Advanced label={`What's new in ${r().version}`}><News release={r()} /></Advanced>}>
          {/* (What an app says when it can't: "from the release page".) */}
          <News release={r()} link={v().ofApp ? "Release page" : undefined} />
        </Show>
      )}</Show>
    </section>
  );
}

function TooOld() {
  const windows = () => /^([a-z]:|\\\\)/i.test(state.server?.home ?? "");
  return (
    <section class="card update-card" data-face="old">
      <div class="update-head">
        <div class="update-text" role="status">
          <h4 class="update-title" tabIndex={-1}>Tessera {state.server?.version}</h4>
          <p class="update-line">This server is too old to update itself. Run this once on the computer it runs on{windows() ? ", in PowerShell" : ""}:</p>
        </div>
      </div>
      <Command text={windows() ? INSTALL_COMMAND_WINDOWS : INSTALL_COMMAND} />
    </section>
  );
}

// ── what runs where ─────────────────────────────────────────────────────
interface Line { name: string; version?: string; says: string }
/** An app not seen for so long says nothing about today. */
const LATELY = 45 * 86_400_000;

function Where() {
  const [devices, { refetch }] = createResource(() => state.ready, () => api.listDevices().catch(() => []));
  // (While the server is away nothing comes: the page says so at once.)
  pageWaitsFor(() => state.conn.state === "connected" && devices.loading);
  onCleanup(onMachinesChanged(() => void refetch()));
  const machines = () => status()?.computers ?? [];
  const latest = () => status()?.latest;
  /** The user's other apps and phones. (A browser always shows what the server has.) */
  const others = createMemo((): Line[] => {
    if (tooOld()) return [];
    return entries(devices.latest ?? [], []).flatMap((c) => c.devices.filter((d) => !d.current && !d.voice_chat && !machines().some((m) => m.id === d.id) && ["app", "phone"].includes(clientOf(d)) && clock() - (d.last_seen ?? 0) < LATELY).map((d) => {
      const behind = !d.version || !!latest() && newer(latest()!.version, d.version);
      return { name: computerName([d], []) || c.name, version: d.version, says: !d.version ? "An older app" : behind ? "Update it there" : "" };
    }));
  });
  /** This app has something of its own to say: the button above isn't about it. */
  const appAlone = () => isTauri && !!app() && !updating() && app()!.version !== (status()?.current ?? app()!.version) && !updateView().press?.app;
  return (
    <Show when={machines().length || others().length || appAlone()}>
      <Scope label="Where Tessera runs" />
      <Card class="update-where">
        <Show when={state.server}><Row title="This server"><Version is={status()?.current ?? state.server!.version} /></Row></Show>
        <Show when={isTauri}><ThisApp /></Show>
        <For each={machines().map((c) => c.id)}>{(id) => <Computer id={id} />}</For>
        <For each={others()}>{(d) => <Row title={d.name}><Version is={d.version} says={d.says} /></Row>}</For>
      </Card>
    </Show>
  );
}

/** What it runs, and what happens there in a word or two: beside each other, so a row stays as high as it is. */
const Version = (props: { is?: string; says?: string }) => (
  <span class="setting-fact update-fact"><span class="update-says">{props.says}</span><span class="update-version">{props.is}</span></span>
);

function Computer(props: { id: string }) {
  // (The row stays the same one while its state changes, so its button keeps the keys.)
  const c = createMemo((before: ComputerUpdate | undefined) => status()?.computers.find((x) => x.id === props.id) ?? before);
  const [busy, setBusy] = createSignal(false);
  const go = async () => {
    setBusy(true);
    try { await updateComputer(props.id); }
    catch (e) { toastError(e, `Couldn't update ${c()!.name}`); }
    finally { setBusy(false); }
  };
  /** (Alone only when the button above doesn't bring it along.) */
  const can = () => !webAccess && (c()!.state === "failed" || c()!.state === "ready" && !computersNext() && !updateView().press?.server);
  const says = () => computerSays(c()!, computersNext());
  /** A sentence of its own stands under the name. */
  const long = () => !!c()!.message || ["by_hand", "failed"].includes(c()!.state);
  return (
    <Row title={c()!.name} help={long() ? says() : undefined}>
      <Version is={c()!.version} says={long() ? "" : says()} />
      <Show when={can() && status()?.latest}>
        <button type="button" class="btn" aria-label={`Update ${c()!.name}`} disabled={busy() || updating() || state.conn.state !== "connected"} onClick={() => void go()}>
          {c()!.state === "failed" ? "Try again" : "Update"}
        </button>
      </Show>
      <Show when={c()!.command}>{(cmd) => <Command text={cmd()} />}</Show>
    </Row>
  );
}

function ThisApp() {
  const version = () => app()?.version ?? __APP_VERSION__;
  const behind = () => appBehind(app(), status()?.latest);
  /** The button above leaves it out. */
  const alone = () => behind() && app()!.way !== "none" && !updateView().press?.app && !updating() && !appStep();
  const never = () => behind() && app()!.way === "none";
  return (
    <Row title="This app" id="this-app" help={never() ? app()!.why ?? "" : ""}>
      <Version is={version()} says={behind() && !never() && status()?.step ? "Comes next" : ""} />
      <Show when={alone()}><button type="button" class="btn" aria-label="Update this app" onClick={startAppOnly}>Update</button></Show>
      <Show when={never()}><button type="button" class="btn" onClick={() => void openExternal(status()!.latest!.page)}>Release page</button></Show>
    </Row>
  );
}

// ── automatic ───────────────────────────────────────────────────────────
function Switches() {
  const [saving, setSaving] = createSignal<"check" | "auto" | null>(null);
  const set = async (which: "check" | "auto", params: { check?: boolean; auto?: boolean }) => {
    setSaving(which);
    try { await setUpdates(params); }
    catch (e) { toastError(e, "Couldn't save it"); }
    finally { setSaving(null); }
  };
  const byHand = () => status()!.way.type === "by_hand";
  const off = () => webAccess || !!saving() || state.conn.state !== "connected";
  return (
    <>
      <Scope label="Automatic" />
      <Card>
        <SwitchRow id="update-check" title="Look for new versions" help="Once a day, from GitHub." checked={status()!.check}
          disabled={off()} saving={saving() === "check"} onChange={(check) => void set("check", check ? { check } : { check, auto: false })} />
        <SwitchRow id="update-auto" title="Install them at night" help={byHand() ? "Not on this server, it is updated by hand." : "While nothing is running."}
          checked={status()!.auto && !byHand()} disabled={off() || byHand()} saving={saving() === "auto"} onChange={(auto) => void set("auto", auto ? { check: true, auto } : { auto })} />
      </Card>
    </>
  );
}
