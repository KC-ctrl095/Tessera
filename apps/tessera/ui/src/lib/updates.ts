// Tessera's own updates (Settings → Updates): what the server and this app know of a new version, and one press
// that brings everything to it. The server goes first (`install_update`, the other computers with it) and is away
// for a moment; when it is back as the new version this app follows (`app_update_start`), or in a web browser the
// page loads itself again. A press is kept on this device, so a reload in the middle goes on where it was.
// Loaded a moment after the start; what the first screen needs of it is in updateState.ts.
import { batch, createEffect, createMemo, createRoot, createSignal, on, onCleanup } from "solid-js";
import type { ReleaseInfo } from "../proto/ReleaseInfo";
import type { UpdateStatus } from "../proto/UpdateStatus";
import { backend, webAccess } from "./backend";
import { appUpdateState, native, onAppUpdate } from "./native";
import { clock } from "./sharedClock";
import { call, onBootstrapped, state } from "./store";
import { awayFor, restart, setRestart, setUpdateNews, thisServer, UPDATE_PATIENCE } from "./updateState";
import { newer, reach, view, words, type AppState, type AppStep, type Known, type Plan } from "./updateView";
import { errorMessage, openSettings, settingsTab } from "./ui";
import { isTauri, lsGet, lsSet } from "./util";
import { persistDraftsForReload } from "./workspace";

const [status, setStatus] = createSignal<UpdateStatus | null>(null);
/** The server is from before updates: it is told how to take one by hand. */
const [tooOld, setTooOld] = createSignal(false);
/** It couldn't say (no rights, a fault). */
const [failure, setFailure] = createSignal("");
const [app, setApp] = createSignal<AppState | null>(null);
const [appStep, setAppStep] = createSignal<AppStep | null>(null);
const [asked, setAsked] = createSignal(false);
const [checking, setChecking] = createSignal(false);
const [wrong, setWrong] = createSignal<{ app: boolean; text: string } | null>(null);
const [done, setDone] = createSignal<string>();
const [late, setLate] = createSignal(false);
export { app, appStep, checking, failure, status, tooOld };

// ── the press, kept over a reload ───────────────────────────────────────
const PLAN = "tessera.update";
/** Nothing heard of it for so long: it is over, whatever became of it. */
const FORGET = 600_000;
const [plan, setPlanSignal] = createSignal<Plan | null>(null);
/** This page is on its way out: what is kept is the fresh one's. */
let leaving = false;
function setPlan(next: Plan | null) {
  setPlanSignal(next);
  if (!leaving) lsSet(PLAN, next ?? undefined);
}
const planHere = () => {
  const p = plan();
  return p && p.server === thisServer() ? p : null;
};

const known = (): Known => ({
  status: status(), app: app(), appStep: appStep(), plan: planHere(), asked: asked(), away: awayFor(),
  late: late(), done: done(), wrong: wrong(), guest: webAccess, now: clock(),
});
export const updateView = createRoot(() => createMemo(() => view(known())));
/** The state in two or three words (the list of sections). */
export const updateWords = () => (tooOld() ? "Needs an update" : status() || awayFor() ? words(known()) : "");
export const updating = () => updateView().face === "running";
/** The other computers follow the server by themselves. */
export const computersNext = () => !!status()?.step || !!planHere()?.computers;

const SEEN = "tessera.updateSeen";
/** What there is to see: a version, and once more when the server has it (at night, or from another device) and only
 *  this app is left. */
const news = () => { const s = status(); return s?.latest && (s.available ? s.latest.version : `${s.latest.version} app`); };
/** The page was looked at: the mark on Settings goes. */
export function updateSeen() {
  const v = news();
  if (v) lsSet(SEEN, v);
  setUpdateNews(false);
}

// ── asking the server ───────────────────────────────────────────────────
const old = (e: unknown) => {
  const { code, message } = e as { code?: string; message?: string };
  return code === "bad_request" && /unknown variant|unknown method|invalid request/i.test(message ?? "");
};
function take(s: UpdateStatus | null) {
  if (!s) return;
  const step = s.step && s.step.stage !== "downloading" ? s.step : null, server = thisServer(), r = restart();
  // About to go: whatever happens to the connection now is the update.
  const known = step && r?.version === step.version && r.server === server && status()?.step?.stage === step.stage;
  batch(() => {
    setTooOld(false);
    setFailure("");
    setStatus(s);
    if (!known) setRestart(step && { version: step.version, since: Date.now(), server });
  });
}
export async function refreshUpdates() {
  const server = thisServer();
  try {
    const s = await call<UpdateStatus>({ method: "get_updates" });
    if (server === thisServer()) take(s);
  } catch (e) {
    if (server !== thisServer() || state.conn.state !== "connected") return;
    batch(() => {
      setTooOld(old(e));
      setFailure(old(e) ? "" : errorMessage(e));
      setRestart(null);
      if (old(e)) setStatus(null);
    });
  }
}
/** Look now. What it couldn't do stands in the answer (`problem`). */
export async function checkUpdates() {
  if (checking()) return;
  setChecking(true);
  setWrong(null);
  try { take(await call<UpdateStatus>({ method: "check_updates" })); }
  catch (e) {
    const s = status();
    if (s && state.conn.state === "connected") setStatus({ ...s, problem: errorMessage(e) });
  }
  finally { setChecking(false); }
}
/** The page opened: what it says is from today, unless looking is switched off. */
export function lookIfStale() {
  const s = status();
  if (s?.check && !s.step && !s.problem && !plan() && Date.now() - (s.checked_at ?? 0) > 6 * 3_600_000) void checkUpdates();
}
export const setUpdates = async (params: { check?: boolean; auto?: boolean }) => take(await call<UpdateStatus>({ method: "set_updates", params }));
export const updateComputer = async (id: string) => take(await call<UpdateStatus>({ method: "update_computer", params: { id, version: status()!.latest!.version } }));

// ── one press ───────────────────────────────────────────────────────────
export async function startUpdate() {
  if (checking()) return;
  // It didn't work before: a mended or a later version may be out by now.
  if (updateView().face === "failed") await checkUpdates();
  const s = status(), what = reach(s, app());
  if (!s?.latest || !what || asked() || updating()) return;
  const version = s.latest.version;
  after = false;
  batch(() => {
    setWrong(null);
    setDone(undefined);
    // (With the plan: started and no step would mean that the app came back as it was.)
    setAppStep(what.server ? null : { stage: "downloading" });
    setLate(false);
    setPlan({ version, server: thisServer(), at: Date.now(), app: what.app, started: !what.server, before: s.last?.at, page: true, computers: what.both });
  });
  if (!what.server) return startApp(s.latest);
  setAsked(true);
  try { take(await call<UpdateStatus>({ method: "install_update", params: { version, computers: true } })); }
  catch (e) {
    // The connection can go before the answer comes: what the server does is said when it is back.
    if (state.conn.state === "connected" && !status()?.step) fail(e, false);
  } finally { setAsked(false); }
}
/** Only this app (its own line on the page). */
export function startAppOnly() {
  const r = status()?.latest;
  if (!r || updating()) return;
  batch(() => {
    setAppStep({ stage: "downloading" });
    setPlan({ version: r.version, server: thisServer(), at: Date.now(), app: true, started: true, page: true });
  });
  void startApp(r);
}
function fail(e: unknown, ofApp: boolean) {
  batch(() => {
    setPlan(null);
    setAppStep(null);
    setWrong({ app: ofApp, text: errorMessage(e) });
  });
}
/** This page (or app) came after the press: it opens where the one before was. */
let after = false;
function reopen(p: Plan | null) {
  if (after && p?.page && !settingsTab()) openSettings("updates");
  after = false;
}
let starting = false;
async function startApp(r: ReleaseInfo) {
  if (starting) return;
  starting = true;
  setWrong(null);
  setAppStep((now) => now ?? { stage: "downloading" });
  try {
    // The app is about to be gone: what is half written has to be kept first.
    persistDraftsForReload();
    await native("app_update_start", { manifest: r.manifest, signature: r.signature });
    // It closes in a moment. (Android mostly ends it before this answer.)
    setAppStep({ stage: "restarting" });
  } catch (e) { fail(e, true); }
  finally { starting = false; }
}

/** One is under way that this page didn't begin (it was loaded anew, or the app went on by itself): it shows it, and hears how it ends. */
async function join() {
  const a = await native<AppState>("app_update_state").catch(() => null), r = status()?.latest;
  if (!a?.running || !r || starting) return;
  setAppStep(a.running);
  if (!planHere()) setPlan({ version: r.version, server: thisServer(), at: Date.now(), app: true, started: true, page: settingsTab() === "updates" });
  void startApp(r);
}

// ── going on where it stopped ───────────────────────────────────────────
/** The page this browser has is from the server's version before: a fresh one, as soon as nothing gets lost by it. */
function reloadPage() {
  const el = document.activeElement as HTMLElement | null;
  const typing = !!el && !el.closest(".composer") && (el.isContentEditable || /^(INPUT|TEXTAREA)$/.test(el.tagName) && !!(el as HTMLInputElement).value);
  try {
    if (typing && document.visibilityState === "visible") throw 0;
    persistDraftsForReload();
  } catch { return void setTimeout(reloadPage, 2000); }
  // It opens again on the page it was on.
  leaving = true;
  if (settingsTab() === "updates") lsSet(PLAN, { version: state.server!.version, server: thisServer(), at: Date.now(), app: false, page: true } satisfies Plan);
  location.reload();
}

function watch() {
  setPlanSignal(lsGet<Plan | null>(PLAN, null));
  after = !!plan();
  createEffect(on(settingsTab, (tab) => {
    const p = plan();
    if (p) setPlan({ ...p, page: tab === "updates" });
  }, { defer: true }));
  let first: { server: string | null; version: string } | undefined;
  onBootstrapped((again) => {
    if (again) return; // (After lost events it is asked for below.)
    const now = { server: thisServer(), version: state.server!.version };
    if (first?.server === now.server && first.version !== now.version && !isTauri && (backend.sameOrigin || webAccess)) reloadPage();
    first ??= now;
    if (first.server !== now.server) first = now;
    void refreshUpdates();
  });
  backend.onEvent((e) => {
    if (e.type === "updates_changed") take(e.status);
    else if (e.type === "resync") void refreshUpdates();
  });
  createEffect(on(thisServer, (_, before) => before && batch(() => {
    setStatus(null);
    setTooOld(false);
    setFailure("");
    setWrong(null);
    setDone(undefined);
  }), { defer: true }));

  // A press goes on when the server is back, and ends when nothing is left to do.
  createEffect(() => {
    const p = planHere(), s = status(), a = app(), step = appStep();
    if (!p || !s || asked() || state.conn.state !== "connected") return;
    if (Date.now() - p.at > FORGET) return setPlan(null);
    if (s.step) return void (Date.now() - p.at > 5000 && setPlan({ ...p, at: Date.now() }));
    const there = !newer(p.version, s.current);
    if (p.app && a && newer(p.version, a.version)) {
      if (p.started) {
        // Opened again, and still the version before: once is enough, the person decides.
        if (!step && !a.running) {
          fail(a.failed || "The new version wasn't installed, so nothing has changed.", true);
          reopen(p);
        }
      } else if (there) {
        setPlan({ ...p, started: true, at: Date.now() });
        if (s.latest?.version === p.version) void startApp(s.latest);
      } else if (s.last && !s.last.ok && s.last.at !== p.before) setPlan(null);
      return;
    }
    if (p.app && isTauri && !a) return; // It says in a moment what it runs.
    if (!there) {
      if (s.last && !s.last.ok && s.last.at !== p.before) setPlan(null);
      return;
    }
    batch(() => {
      setPlan(null);
      setDone(p.version);
      reopen(p);
    });
    // (The server is there already: this is for the others, also those that connect later.)
    if (p.computers) void call<UpdateStatus>({ method: "install_update", params: { version: p.version, computers: true } }).then(take, () => {});
  });

  // Away, and no longer because of the update.
  createEffect(on([restart, () => state.conn.state], ([r, conn], before) => {
    if (conn === "connected") setLate(false);
    else if (before?.[0] && !r) setLate(true);
  }));
  // The app was to start again and is still here.
  createEffect(() => {
    if (appStep()?.stage !== "restarting") return;
    const timer = setTimeout(() => fail("It didn't start again by itself. Close Tessera, open it, and look here once more.", true), UPDATE_PATIENCE);
    onCleanup(() => clearTimeout(timer));
  });
  createEffect(() => {
    const s = status();
    const ready = !!s?.latest && (s.available || !!reach(s, app()));
    setUpdateNews(ready && !s!.step && lsGet<string | null>(SEEN, null) !== news() && settingsTab() !== "updates");
  });

  if (isTauri) {
    void appUpdateState().then((a) => batch(() => {
      setApp(a);
      if (!a?.failed || a.running) return;
      const p = plan();
      fail(a.failed, true);
      reopen(p);
    })).catch(() => {});
    // Under way since before this page: joined as soon as it is known what it takes.
    createEffect(on([app, () => !!status()?.latest], ([a, known]) => void (a?.running && known && join())));
    void onAppUpdate((step) => {
      // (The last ones can come after it has failed: then nothing is under way.)
      if (starting) setAppStep(step);
      else void join();
    }).catch(() => {});
  }
  if (state.ready) {
    first = { server: thisServer(), version: state.server!.version };
    void refreshUpdates();
  }
}
createRoot(watch);
