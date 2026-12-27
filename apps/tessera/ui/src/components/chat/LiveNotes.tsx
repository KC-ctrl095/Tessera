import { Show, createEffect, createMemo, createSignal, lazy, onMount } from "solid-js";
import { paneAction } from "../../lib/bus";
import { useClock } from "../../lib/clock";
import { sendMessage } from "../../lib/send";
import { api, state, type SessionState } from "../../lib/store";
import { lineWords } from "../../lib/chatLine";
import { CANT_START, failure, waitWords, type Activity } from "../../lib/turnState";
import { saysState } from "../../lib/told";
import { toastError } from "../../lib/ui";
import { fmtDuration } from "../../lib/util";
import { Icon } from "../icons";
import { usePane } from "../PaneContext";
import "./BrowserStep";
import "./Thinking";
const SignInAgain = lazy(() => import("../signin/Again"));
const Guard = lazy(() => import("../signin/Guard"));
export { ActivityLine } from "./Activity";
export { goesOnAfter } from "./Commands";
export { StepLine, Work, WorkDetail } from "./TaskLedger";
export { begun, workPage, WorkList, works } from "../../lib/workPage";

/** Behind the words of a line at work: how far its plan is, and for how long it has been at it. */
function Progress(props: { step?: string; since: number | null; now: number }) {
  const elapsed = () => props.since ? props.now - props.since : 0;
  return <>
    <Show when={props.step}><span class="turn-step">{props.step}</span></Show>
    <Show when={elapsed() >= 1000}><span class="turn-time">{fmtDuration(elapsed())}</span></Show>
  </>;
}

/**
 * What a turn at work is doing, and for how long. `words`: opened, its steps say that, and this for how long it has
 * been at all of it (`since`).
 * `planned`: its plan stands right above, and its bar shows how far that is.
 */
export function Action(props: { activity?: Activity; words?: string; planned?: boolean; since: number | null; foreground: boolean }) {
  let el!: HTMLSpanElement;
  const pane = usePane();
  const now = () => props.activity;
  const asks = createMemo(() => now()?.tone === "warn");
  // (Not that the person is needed, and for what: that the card says, or the line over the message box. Here stands how much it did before that, or nothing.)
  const says = createMemo(() => !asks() && "turn");
  onMount(() => createEffect(() => { const what = says(); if (what) saysState(pane.paneId, what, el); }));
  const whole = () => !!props.words && !/^(approval|local|waiting|compacting)$/.test(now()?.kind ?? "");
  const since = () => asks() || now()?.kind === "local" ? null : whole() || !now() ? props.since : now()!.since;
  const clock = useClock(() => !!(since() || now()?.until) && props.foreground);
  // One text node, including file names. A newer action replaces
  // the old one even if several arrive before the browser's next paint.
  const label = createMemo(() => {
    const a = now();
    if (asks()) return props.words ?? "";
    if (a && /^(approval|local|waiting|compacting)$/.test(a.kind)) return waitWords(a, clock());
    // Opened: how much it has done, unless its plan says how far it is.
    if (props.words) return a?.step ? "Working" : props.words;
    return a ? lineWords(a) : "Working";
  });
  return <>
    {/* Not a live region: the label changes with every call. The transcript says the few things
        worth hearing (waiting for the person, the end of the turn) in one place. */}
    <span ref={el} class="turn-fold-sum turn-fold-now" classList={{ waits: /^(local|waiting)$/.test(now()?.kind ?? "") }} title={label()}>{label()}</span>
    <Progress step={props.planned ? undefined : (props.activity ?? now())?.step} since={since()} now={clock()} />
  </>;
}

/** Waits this long and longer give the person something to decide (ms). */
const LONG = 7000;
/** claude_code.rs `SIGN_IN_ENDED`, engine.rs `model_failed`. */
const SIGNED_OUT = /^Your (Claude|ChatGPT) sign-in ended\.$/;
/** Where on the other computer the same button is. */
const HERE = "Open this chat in Tessera there";
/**
 * What helps while the model doesn't answer (`activity`), or after a turn that ended without its answer (`failed`:
 * why): right by the words that say so.
 */
export function Help(props: { session: SessionState; activity?: Activity; failed?: string }) {
  const pane = usePane();
  const info = () => props.session.info;
  const claude = () => state.providers.some(p => p.id === info().model.provider && p.kind === "claude_code");
  // Once offered it stays for the whole wait, also while the next try is on its way.
  const waits = createMemo<boolean>(was => !!props.activity?.until && (was || props.activity.until - Date.now() > LONG), false);
  // Claude Code asks again by itself: there is nothing to hurry. What a provider refused it would refuse again.
  const again = () => !!state.server?.try_again && (props.failed ? !props.failed.includes("for safety reasons") : !claude());
  const [asked, setAsked] = createSignal(false);
  // Its sign-in ended: that is done right here, and then the turn goes out again.
  const [signing, setSigning] = createSignal(false);
  const [signed, setSigned] = createSignal(false);
  const signedOut = () => SIGNED_OUT.test(props.failed ?? "") && state.providers.some(p => p.id === info().model.provider && /^(claude_code|openai_codex)$/.test(p.kind) && !p.authenticated);
  const tryAgain = () => {
    setAsked(true);
    void api.tryAgain(info().id).catch(e => toastError(e, "Couldn’t try again")).finally(() => setAsked(false));
  };
  // Windows has to allow it first: that is one press, and then the turn goes out again too.
  const [allowed, setAllowed] = createSignal(false);
  const other = () => <button type="button" class="btn btn-sm" onClick={() => paneAction(pane.paneId, "model")}>Use another model</button>;
  return <Show when={(props.failed || waits()) && !/^(channel|subagent)$/.test(info().kind)}>
    <Show when={props.failed !== CANT_START || allowed()} fallback={
      <div class="turn-signin"><Guard provider={info().model.provider} where={HERE} onDone={(_, here) => { setAllowed(true); if (here) tryAgain(); }}>{other()}</Guard></div>
    }><div class="turn-help">
      <Show when={signing() || signedOut()} fallback={
        <Show when={again()}><button type="button" class="btn btn-sm" disabled={asked()} onClick={tryAgain}>{props.failed ? "Try again" : "Try now"}</button></Show>
      }>
        <Show when={!signed()}><button type="button" class="btn btn-sm" aria-expanded={signing()} onClick={() => setSigning(!signing())}>{signing() ? "Close" : "Sign in"}</button></Show>
      </Show>
      <Show when={!signing()}>{other()}</Show>
    </div></Show>
    <Show when={signing()}><div class="turn-signin"><SignInAgain provider={info().model.provider} onSigned={setSigned} onDone={() => { setSigning(false); setSigned(false); tryAgain(); }} /></div></Show>
  </Show>;
}

/**
 * A turn that answered, but Windows refused what it wanted to run: asked once under the answer, however many commands
 * it was. Allowed, here or there, the same place asks the agent to go on.
 */
export function Refused(props: { session: SessionState }) {
  const [allowed, setAllowed] = createSignal(false);
  return <Show when={allowed()} fallback={<Guard where={HERE} onDone={() => setAllowed(true)} />}>
    <div class="signin signin-allow">
      <p class="signin-now" role="status">Windows lets AI run programs now.</p>
      <div class="signin-act"><button type="button" class="btn btn-primary" onClick={() => void sendMessage(props.session.info.id, { content: [{ type: "text", text: "Try again, Windows allows it now." }], files: [], delivery: "follow_up" })}>Try again</button></div>
    </div>
  </Show>;
}

/** The person stopped it: this stands where the answer breaks off. That it was stopped, its line says already. */
export function GoOn(props: { session: SessionState }) {
  const go = (e: { currentTarget: HTMLButtonElement }) => {
    e.currentTarget.disabled = true;
    void sendMessage(props.session.info.id, { content: [{ type: "text", text: "Continue" }], files: [], delivery: "follow_up" });
  };
  return <div class="turn-help"><button type="button" class="btn btn-sm" onClick={go}>Continue</button></div>;
}

/**
 * A turn that ended without its answer: why, in words for the person, and what helps right by them, as long as
 * nothing has come after it (`last`). What the provider said stands behind the arrow.
 */
export function Failed(props: { session: SessionState; text: string; last: boolean }) {
  const said = createMemo(() => failure(props.text));
  const again = () => props.last && !!state.server?.try_again;
  // What the button says needs no sentence.
  const why = () => again() ? said().why.replace(/ Send a message (to|later) [^.]*\.$/, "") : said().why;
  const [open, setOpen] = createSignal(false);
  const words = () => <><Icon name="alertCircle" size={14} /><span>{why()}</span></>;
  return <div class="failed" data-over={(!props.last && SIGNED_OUT.test(said().why)) || undefined}>
    <div class="failed-row" role="alert">
      <Show when={said().more} fallback={<div class="small-line notice notice-error">{words()}</div>}>
        <button type="button" class="small-line notice notice-error" aria-expanded={open()} onClick={() => setOpen(!open())}>{words()}<Icon name="chevronDown" size={13} class="chev" /></button>
      </Show>
      <Show when={props.last}><Help session={props.session} failed={said().why} /></Show>
    </div>
    <Show when={open()}><p class="small-more failed-more">{said().more}</p></Show>
  </div>;
}
