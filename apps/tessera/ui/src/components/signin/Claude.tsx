// Signing in to a Claude plan, wherever it is needed: the first run, Settings → Models, a chat whose sign-in ended.
//
// Tessera has no sign-in to Claude of its own. The server starts Anthropic's installer, then Anthropic's unmodified
// `claude auth login`, and this shows that program's own terminal: what it says is Anthropic's, what is typed or
// pasted goes to it. The address it prints is recognised here only so that it can be opened with one press.
// Whether it worked is what `claude auth status` says afterwards.
//
// What opens it also closes it: gone, the program it shows ends. It asks nothing by itself: opened by "Sign in", it
// starts the sign-in at once, and only what has to be installed first gets a button of its own.
import { For, Match, Show, Switch, createEffect, createSignal, lazy, on, onCleanup, onMount } from "solid-js";
import type { ClaudeCodeInfo } from "../../proto/ClaudeCodeInfo";
import type { ClaudeStep } from "../../proto/ClaudeStep";
import { resolvedTheme } from "../../lib/prefs";
import { anthropicPage } from "../../lib/shownPages";
import { api, refreshProviders, state } from "../../lib/store";
import { closeTerminal, KEYS, startClaudeSetup, TERMINAL_THEMES, type TerminalInfo } from "../../lib/terminal";
import { errorMessage } from "../../lib/ui";
import { openExternal, touchUi } from "../../lib/util";
import { Icon, Spinner } from "../icons";
import { CopyButton } from "../primitives";
import type { TermViewHandle } from "../terminal/TermView";
import Guard from "./Guard";
import "../../styles/terminal.css";
import "../../styles/signin.css";

const TermView = lazy(() => import("../terminal/TermView"));
const INSTALL_PAGE = "https://code.claude.com/docs/en/setup";
const SIGN_IN_PAGE = "https://code.claude.com/docs/en/authentication";

/** "max" as the plan is called. */
export const planName = (i?: ClaudeCodeInfo | null) => (i?.plan ? i.plan.replace(/^./, (c) => c.toUpperCase()) : "");

const DOES: Record<ClaudeStep, string> = { install: "Install Claude Code", update: "Update Claude Code", sign_in: "Sign in" };

/** A run: its step, and its terminal when it was there already (after a reload). */
interface Run {
  step: ClaudeStep;
  terminal?: string;
}

export default function ClaudeSignIn(props: {
  /** Another Claude account than the usual one. */
  provider?: string;
  /** Sign in although Claude Code still is (it ends soon, or a chat was told that it ended). */
  again?: boolean;
  onDone: (info: ClaudeCodeInfo) => void;
}) {
  const [info, setInfo] = createSignal<ClaudeCodeInfo | null>(null);
  const [said, say] = createSignal<string | null>(null);
  const [run, setRun] = createSignal<Run | null>(null);
  /** Its program ended: the terminal stays readable. */
  const [over, setOver] = createSignal(false);
  const [checking, setChecking] = createSignal(true);
  const [page, setPage] = createSignal<string | null>(null);
  const [went, setWent] = createSignal(false);
  /** The clipboard can't be read here: the terminal's own input is shown for the system's Paste. */
  const [box, setBox] = createSignal(false);
  const [deeper, setDeeper] = createSignal(false);
  const [term, setTerm] = createSignal<TermViewHandle>();
  let root!: HTMLDivElement;
  let id: string | undefined;
  let gone = false;
  let done = false;

  const provider = () => props.provider ?? "claude-code";
  const next = (): ClaudeStep => info()?.next ?? "sign_in";
  const ready = (i: ClaudeCodeInfo) => i.signed_in && !i.api_key && !i.needs_guard;
  /** Windows has to allow it first. */
  const waits = () => !!info()?.needs_guard && !live();
  const live = () => !!run() && !over();
  /** It was told something, or has no page to show after a while: it may ask to choose, which a phone has no keys for. */
  const [typed, setTyped] = createSignal(false);
  const [asks, setAsks] = createSignal(false);
  createEffect(() => {
    setAsks(false);
    if (!live() || page()) return;
    const t = setTimeout(() => setAsks(true), 2500);
    onCleanup(() => clearTimeout(t));
  });
  /** A server from before it could do this. */
  const old = () => { const i = info(); return i && !i.next && !i.needs_guard && !ready(i) ? i : null; };

  const ask = async (refresh: boolean) => {
    setChecking(true);
    try {
      const i = await api.claudeCodeStatus(refresh, props.provider);
      if (!gone) setInfo(i);
      return i;
    } finally {
      if (!gone) setChecking(false);
    }
  };
  const finish = async (i: ClaudeCodeInfo) => {
    if (done || gone) return;
    done = true;
    setRun(null);
    // (What stands around it may go once the account is ready: it is done all the same.)
    await refreshProviders(true);
    props.onDone(i);
  };
  const start = (step: ClaudeStep) => {
    id = undefined;
    say(null);
    setPage(null);
    setWent(false);
    setTyped(false);
    setBox(false);
    setOver(false);
    setRun({ step });
  };
  /** How things stand, and what follows from it. */
  const look = async (refresh: boolean, first = false, quiet = false) => {
    try {
      const i = await ask(refresh);
      if (gone || live()) return;
      if (first && i.running) {
        id = i.running.terminal;
        setRun(i.running);
      } else if (i.needs_guard) return i;
      else if (ready(i) && !(first && props.again)) await finish(i);
      else if (first && !old() && next() === "sign_in" && !i.blocked) start("sign_in");
      return i;
    } catch (e) {
      if (!gone && !quiet) say(errorMessage(e));
    }
  };

  /** Windows allows it now. Where that was pressed the next step begins at once; another device offers it. */
  const allowed = async (i: ClaudeCodeInfo, here: boolean) => {
    setInfo(i);
    if (ready(i)) await finish(i);
    else if (here && !i.blocked) start(next());
  };

  const ended = async (step: ClaudeStep, code: number | null, reason: string) => {
    if (gone || over()) return;
    setOver(true);
    setBox(false);
    id = undefined;
    // (Ended from outside, as by a restart: that is the reason, also when nobody answers just now.)
    const i = await look(true, false, code === null);
    if ((!i && code !== null) || gone || done) return;
    if (i && step !== "sign_in" && i.next === "sign_in" && !i.blocked) return start("sign_in");
    say(
      code === null
        ? reason === "continued on another device" ? "Continued on another device." : /server stopped|isn't open/.test(reason) ? "Tessera restarted. Try again." : "It was open for too long. Try again."
        : step !== "sign_in" ? "Claude Code wasn’t installed."
        : i!.api_key ? "Claude Code uses an API key now, billed by use." : "You aren’t signed in yet.",
    );
  };

  onMount(() => void look(false, true));
  // Signed in meanwhile by another device or by hand. (The program here has a moment to end by itself first.)
  createEffect(on(() => state.providers.find((p) => p.id === provider())?.authenticated, (yes) => {
    if (!yes) return;
    const t = setTimeout(() => void ask(false).then((i) => { if (ready(i)) void finish(i); }, () => null), live() ? 3000 : 0);
    onCleanup(() => clearTimeout(t));
  }, { defer: true }));
  onCleanup(() => {
    gone = true;
    // (A connection that only broke off keeps its program: it is there again after it.)
    if (id && state.conn.state === "connected") void closeTerminal(id);
  });

  /** What was pasted is complete: the program gets Enter as well (on its own, or it would be part of what was pasted). */
  const pasted = () => {
    const t = term();
    setBox(false);
    setTyped(true);
    setTimeout(() => t?.send("\r"), 150);
  };
  const paste = async () => {
    if (await term()?.pasteClipboard()) pasted();
  };
  const showBox = () => {
    setBox(true);
    requestAnimationFrame(() => root.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")?.focus());
  };
  const colors = () => TERMINAL_THEMES[resolvedTheme()];

  return (
    <div class="signin" ref={root}>
      <Show when={old()}>{(i) => <ByHint info={i()} provider={props.provider} onDone={(i) => void finish(i)} />}</Show>
      <Show when={run()} keyed>
        {(r) => (
          <>
            <p class="signin-now" role="status">
              <Show when={live()} fallback={<Show when={said()} fallback={<Spinner size={13} />}>{said()}</Show>}>
                <Show when={r.step === "sign_in"} fallback={<><Spinner size={13} /> {r.step === "update" ? "Updating Claude Code" : "Installing Claude Code"}</>}>
                  {box() ? (touchUi() ? "Touch and hold the box, then choose Paste." : "Press Ctrl V.") : went() ? "Waiting for you to finish in the browser" : page() ? "Sign in on Anthropic’s page" : "Signing in with Claude Code"}
                </Show>
              </Show>
            </p>
            <div
              class="signin-term"
              classList={{ boxed: box() }}
              data-over={over() || undefined}
              style={{ "--term-bg": colors().background, "--term-fg": colors().foreground }}
              // (Before the terminal takes it, which tells nobody.)
              ref={(el) => el.addEventListener("paste", () => box() && pasted(), true)}
            >
              <TermView
                termId={r.terminal}
                machine={null}
                open={(cols, rows) => startClaudeSetup(r.step, props.provider, cols, rows)}
                touch={touchUi()}
                theme={resolvedTheme()}
                fontSize={13}
                onTitle={() => {}}
                modify={(data) => (setTyped(true), data)}
                onPage={(url) => setPage(anthropicPage(url) ?? page())}
                onNoClipboard={showBox}
                onOpened={(t: TerminalInfo) => {
                  // Closed while it was starting: nobody would end it.
                  if (gone) return void closeTerminal(t.id);
                  id = t.id;
                  if (!touchUi()) term()?.focus();
                }}
                onExit={(code, reason) => void ended(r.step, code, reason)}
                onError={(why) => (setRun(null), say(why), void ask(true).catch(() => null))}
                handle={setTerm}
              />
            </div>
            <Show when={live() && r.step === "sign_in"}>
              <div class="signin-act">
                <button type="button" class="btn" classList={{ "btn-primary": !!page() && !went() }} disabled={!page()} onClick={() => (setWent(true), void openExternal(page()!))}>
                  Open sign-in page
                </button>
                <button type="button" class="btn" classList={{ "btn-primary": went() }} onClick={() => void paste()}>
                  Paste code
                </button>
                <Show when={touchUi() && (typed() || asks())}>
                  <span class="signin-keys">
                    <For each={[["Up", KEYS.up, "chevronUp"], ["Down", KEYS.down, "chevronDown"], ["Enter", "\r", null]] as const}>
                      {([name, key, icon]) => (
                        <button type="button" class="btn" aria-label={name} onPointerDown={(e) => e.preventDefault()} onClick={() => term()?.send(key)}>
                          {icon ? <Icon name={icon} size={16} /> : name}
                        </button>
                      )}
                    </For>
                  </span>
                </Show>
              </div>
            </Show>
          </>
        )}
      </Show>
      <Show when={waits()}>
        <Guard provider={props.provider} where="Open Tessera there, choose Claude" onDone={(i, here) => void allowed(i, here)} />
      </Show>
      <Show when={!live() && !old() && !waits()}>
        <Show when={!run() && (said() || info()?.blocked || checking())}>
          <p class="signin-now" role="status">
            <Show when={said() ?? info()?.blocked} fallback={<Spinner size={13} />}>
              {said() ?? info()?.blocked}
            </Show>
          </p>
        </Show>
        <Show when={!checking() && !info()?.blocked}>
          <div class="signin-act">
            <button type="button" class="btn btn-primary" onClick={() => start(next())}>
              {said() && (over() || next() === "sign_in") ? "Try again" : DOES[next()]}
            </button>
          </div>
        </Show>
      </Show>
      <Show when={!waits() && (info()?.by_hand || info()?.blocked)}>
        <Show when={deeper() || info()?.blocked} fallback={<button type="button" class="link-btn signin-deeper" onClick={() => setDeeper(true)}>Do it by hand</button>}>
          <ByHand info={info()!} checking={checking()} check={() => void look(true)} live={live()} />
        </Show>
      </Show>
    </div>
  );
}

/** The same with one's own hands, in a terminal of the computer that runs Tessera: Anthropic's command for its system. */
function ByHand(props: { info: ClaudeCodeInfo; checking: boolean; live: boolean; check: () => void }) {
  return (
    <div class="signin-hand">
      <Show when={props.info.by_hand}>
        <p>In a terminal on the computer that runs Tessera, as the user it runs as:</p>
        <div class="claude-cmd">
          <code>{props.info.by_hand}</code>
          <CopyButton text={() => props.info.by_hand!} label="Copy" />
        </div>
      </Show>
      <div class="signin-act">
        <Show when={!props.live}>
          <button type="button" class="btn" disabled={props.checking} onClick={props.check}>
            Check again
          </button>
        </Show>
        <button type="button" class="link-btn" onClick={() => void openExternal(props.info.next === "sign_in" ? SIGN_IN_PAGE : INSTALL_PAGE)}>
          Anthropic’s instructions <Icon name="external" size={12} />
        </button>
      </div>
    </div>
  );
}

/** With a server from before it could do this: its sentence about what is missing, and a look whether it was done. */
function ByHint(props: { info: ClaudeCodeInfo; provider?: string; onDone: (info: ClaudeCodeInfo) => void }) {
  const [asked, setAsked] = createSignal<ClaudeCodeInfo | null>(null);
  const [checking, setChecking] = createSignal(false);
  const [said, say] = createSignal<string | null>(null);
  const info = () => asked() ?? props.info;
  const page = () => /\((https:\/\/[^)\s]+)\)/.exec(info().hint)?.[1];
  const check = async () => {
    setChecking(true);
    say(null);
    try {
      const i = await api.claudeCodeStatus(true, props.provider);
      setAsked(i);
      if (i.signed_in && !i.api_key) return props.onDone(i);
      say(i.installed ? "Claude Code there is not signed in with a plan yet." : "Claude Code was not found there yet.");
    } catch (e) {
      say(errorMessage(e));
    } finally {
      setChecking(false);
    }
  };
  return (
    <>
      <p class="signin-hint">
        <For each={info().hint.replace(/ \(https:\/\/[^)\s]+\)/, "").split("`")}>{(part, i) => (i() % 2 ? <code>{part}</code> : part)}</For>
      </p>
      <div class="signin-act">
        <button type="button" class="btn btn-primary" disabled={checking()} onClick={() => void check()}>
          <Switch fallback="Check again">
            <Match when={checking()}>
              <Spinner size={14} /> Checking…
            </Match>
          </Switch>
        </button>
        <Show when={page()}>
          <button type="button" class="link-btn" onClick={() => void openExternal(page()!)}>
            How to install it <Icon name="external" size={12} />
          </button>
        </Show>
      </div>
      <p class="signin-now" role="status">
        {said()}
      </p>
    </>
  );
}
