// Signing in to a ChatGPT account, wherever it is needed: the first run, Settings → Models, a chat whose sign-in ended.
//
// OpenAI's page opens in the person's browser and leads back to this device, then to the server. Where nothing can
// come back (this page runs on another computer than Tessera, a port is taken, no browser) it is a code, and that is
// one press away all the time. The server keeps the attempt and knows how it stands: this asks it and shows it here,
// where it was begun. What opened this closes it, and with it the sign-in ends.
import { Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import type { SignIn } from "../../proto/SignIn";
import { answerSignIn, cancelSignIn, codePageInApp, forgetSignIn, getSignIn, keepSignIn, keptSignIn, onServersComputer, openInApp, pageInApp, signInPage, startSignIn, stopInApp, waitsInApp, type SignInWay } from "../../lib/signin";
import { refreshProviders, state } from "../../lib/store";
import { errorMessage, toast } from "../../lib/ui";
import { copyText, isTauri } from "../../lib/util";
import { Spinner } from "../icons";
import { CopyButton } from "../primitives";
import "../../styles/signin.css";
import "../../styles/signin-chatgpt.css";

const ASK_MS = 1500;
/** Drawn anew somewhere else within this time, it goes on. */
const LEAVE_MS = 1500;
const leaving = new Map<string, ReturnType<typeof setTimeout>>();

/** "plus" as the plan is called. */
const planName = (plan?: string) => (plan ? plan.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : "");

export default function ChatGptSignIn(props: {
  provider: string;
  onDone: () => void;
  /** It worked, and says so until `onDone`: nothing is left to press beside it. */
  onSigned?: (yes: boolean) => void;
}) {
  const provider = props.provider;
  const [it, setIt] = createSignal<SignIn | null>(null);
  const [way, setWay] = createSignal<SignInWay>("browser");
  /** A browser has the page; else the button is what comes next. */
  const [went, setWent] = createSignal(false);
  /** What went wrong before the server had anything to say about it. */
  const [said, say] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(true);
  const [copied, setCopied] = createSignal(false);
  const [help, setHelp] = createSignal(false);
  const [until, setUntil] = createSignal(0);
  const [now, setNow] = createSignal(Date.now());
  const [address, setAddress] = createSignal("");
  let gone = false;
  let done = false;
  /** Each beginning makes the answers to an earlier one worthless. */
  let round = 0;

  const status = () => it()?.state;
  const going = () => status() === "waiting" || status() === "finishing";
  createEffect(() => props.onSigned?.(status() === "signed_in"));
  const page = () => signInPage(way() === "code" ? it()?.code_url : it()?.url);
  const minutes = createMemo(() => Math.max(1, Math.round((until() - now()) / 60_000)));
  const authed = () => !!state.providers.find((p) => p.id === provider)?.authenticated;
  const wasAuthed = authed();

  const finish = (s: SignIn | null) => {
    if (done || gone) return;
    done = true;
    forgetSignIn(provider);
    if (s?.id) stopInApp(s.id);
    if (s?.same_as) toast({ level: "warning", message: `That is the same ChatGPT account as “${s.same_as}”. They share one plan and its limits.` });
    setIt((was) => ({ ...(s ?? was)!, state: "signed_in" }));
    // Read once, then out of the way. (What stands around it may be gone by then: it is done all the same.)
    void Promise.all([refreshProviders(), new Promise((r) => setTimeout(r, 1100))]).then(() => props.onDone());
  };
  /** How it stands now. */
  const take = (s: SignIn) => {
    setIt(s);
    setNow(Date.now());
    if (going()) {
      const end = Date.now() + s.left_ms;
      // (Each answer took its own time on the way: only a real change counts.)
      if (Math.abs(end - until()) > 5000) setUntil(end);
      if (s.id) keepSignIn(provider, s.id, way());
      return;
    }
    if (s.state === "signed_in") return finish(s);
    forgetSignIn(provider);
    if (s.id) stopInApp(s.id);
  };

  /** One thing at a time, and its answer only if nothing else was begun meanwhile. */
  const run = async (what: () => Promise<SignIn | null>) => {
    const mine = ++round;
    say(null);
    setHelp(false);
    setCopied(false);
    setBusy(true);
    try {
      const s = await what();
      if (!s) return;
      if (gone || mine !== round) return void (gone && cancelSignIn(s.id));
      take(s);
    } catch (e) {
      if (gone || mine !== round) return;
      setIt(null);
      say(state.conn.state === "connected" ? errorMessage(e) : "Tessera can’t be reached.");
    } finally {
      if (mine === round) setBusy(false);
    }
  };
  const codeFor = async (id?: string) => {
    setWay("code");
    // (Its page is another one than the one that may be open.)
    setWent(false);
    return startSignIn({ provider, way: "code", ...(id ? { id } : {}) });
  };
  const byCode = () => run(() => codeFor(status() === "waiting" ? it()?.id : undefined));
  const begin = () =>
    run(async () => {
      setWent(false);
      if (isTauri) {
        setWay("browser");
        const o = await openInApp(provider);
        if (!o) return codeFor();
        setWent(o.opened);
        // No browser on this device: the page can be opened on any other, with a code.
        return o.opened ? o.signIn : codeFor(o.signIn.id);
      }
      if (!onServersComputer()) return codeFor();
      setWay("browser");
      const s = await startSignIn({ provider, way: "browser", here: true });
      if (!s.url) setWay("code");
      else openTab(signInPage(s.url));
      return s;
    });
  /** Nothing can come back by itself: the address it ends on is brought here by hand. */
  const byHand = () =>
    run(() => {
      setWay("paste");
      setWent(false);
      setAddress("");
      return startSignIn({ provider, way: "browser" });
    });

  const openTab = (url: string | null) => {
    if (!url) return;
    // First without the page: so it is known whether the browser opened anything, and that page knows nothing of this one.
    const tab = window.open("about:blank", "_blank");
    if (!tab) return;
    tab.opener = null;
    tab.location.replace(url);
    setWent(true);
  };
  const openPage = () => {
    // It is asked for there: on a phone that page lies over this one.
    if (way() === "code") void copyText(it()!.code!).then(setCopied, () => null);
    if (way() === "browser" && isTauri) {
      void pageInApp(it()!.id).then((opened) => (opened ? setWent(true) : void byCode()), () => void byCode());
    } else if (isTauri) {
      void codePageInApp(page()!).then(setWent, () => null);
    } else openTab(page());
  };
  const bring = async (e: Event) => {
    e.preventDefault();
    if (!address().trim() || busy()) return;
    say(null);
    setBusy(true);
    try {
      take(await answerSignIn(it()!.id, address().trim()));
    } catch (err) {
      say(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const ask = async () => {
    const s = it();
    if (!s?.id || !going() || busy() || state.conn.state !== "connected") return setNow(Date.now());
    const mine = round;
    // (Not reached for a moment: the server goes on with it.)
    const next = await getSignIn(s.id).catch(() => null);
    if (next && !gone && !done && mine === round) take(next);
  };

  onMount(() => {
    clearTimeout(leaving.get(provider));
    leaving.delete(provider);
    const timer = setInterval(() => void ask(), ASK_MS);
    const back = () => document.visibilityState === "visible" && void ask();
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    onCleanup(() => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    });
    const kept = keptSignIn(provider);
    if (!kept) return void begin();
    void run(async () => {
      const s = await getSignIn(kept.id).catch(() => null);
      if (s?.state !== "waiting" && s?.state !== "finishing" && s?.state !== "signed_in") {
        forgetSignIn(provider);
        queueMicrotask(() => gone || void begin());
        return null;
      }
      setWay(kept.way);
      setWent(true);
      // The phone had ended the app: nothing waits for the browser any more.
      if (isTauri && kept.way === "browser" && s.state === "waiting" && !(await waitsInApp(s.id))) return codeFor(s.id);
      return s;
    });
  });
  // An older server tells the end of it only by the account itself.
  createEffect(on(authed, (yes) => yes && !wasAuthed && it() && !it()!.id && finish(null), { defer: true }));
  onCleanup(() => {
    gone = true;
    const id = it()?.id;
    if (done || !going() || !id) return;
    leaving.set(provider, setTimeout(() => (leaving.delete(provider), forgetSignIn(provider), cancelSignIn(id)), LEAVE_MS));
  });

  const Open = (p: { first: boolean }) => (
    <button type="button" class="btn" classList={{ "btn-primary": p.first }} disabled={!page() || busy()} onClick={openPage}>
      Open sign-in page
    </button>
  );
  /** The other way, under what comes next. */
  const Deeper = (p: { does: () => unknown; children: string }) => (
    <button type="button" class="link-btn signin-deeper" disabled={busy()} onClick={() => void p.does()}>{p.children}</button>
  );
  /** Another way than a code: by itself where something can come back, else with the address by hand. */
  const noCode = () => (isTauri || onServersComputer() ? begin() : byHand());
  const Waits = () => (
    <p class="signin-now" role="status">
      <Spinner size={13} /> Waiting for you to finish in the browser
    </p>
  );
  const why = () => {
    const s = it();
    if (said()) return said();
    if (s?.state === "gone") return s.why === "replaced" ? "Continued on another device." : "Tessera restarted. Try again.";
    if (s?.why === "expired" && way() === "code") return "This code ran out.";
    return s?.message ?? null;
  };

  return (
    <div class="signin signin-chatgpt">
      <Switch
        fallback={
          <Show when={busy()} fallback={
            <div class="signin-act">
              <button type="button" class="btn btn-primary" onClick={() => void begin()}>Sign in</button>
            </div>
          }>
            <p class="signin-now" role="status"><Spinner size={13} /> Asking OpenAI</p>
          </Show>
        }
      >
        <Match when={status() === "signed_in"}>
          <p class="signin-now signin-ok" role="status">
            {["Signed in", planName(it()?.plan)].filter(Boolean).join(" · ")}
          </p>
        </Match>
        <Match when={status() === "finishing"}>
          <p class="signin-now" role="status"><Spinner size={13} /> Signing you in</p>
        </Match>
        <Match when={going() && way() === "browser"}>
          <Show when={went()}><Waits /></Show>
          <div class="signin-act">
            <Open first={!went()} />
          </div>
          <Deeper does={byCode}>Use a code instead</Deeper>
        </Match>
        <Match when={going() && way() === "paste"}>
          <p class="signin-now">1. Open the sign-in page and sign in.</p>
          <div class="signin-act"><Open first={!went()} /></div>
          <p class="signin-now">2. It ends on a page that doesn’t load. Copy its address and paste it here.</p>
          <form class="signin-paste" onSubmit={(e) => void bring(e)}>
            <input
              class="input mono"
              aria-label="Address of the page that doesn’t load"
              placeholder="http://127.0.0.1:1455/…"
              value={address()}
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
              enterkeyhint="go"
              onInput={(e) => (setAddress(e.currentTarget.value), say(null))}
            />
            <button type="submit" class="btn" classList={{ "btn-primary": went() }} disabled={busy() || !address().trim()}>Sign in</button>
          </form>
          <Show when={said()}><p class="signin-now signin-bad" role="alert">{said()}</p></Show>
          <Deeper does={byCode}>Use a code instead</Deeper>
        </Match>
        <Match when={going() && it()?.code}>
          <div class="signin-code">
            <span class="code-big mono">{it()!.code}</span>
            <CopyButton text={() => it()!.code!} label="Copy code" size={16} />
          </div>
          <p class="signin-now" role="status">
            {copied() ? "Copied. Paste it there" : went() ? "Waiting for you to enter it" : "Enter it on the sign-in page"}
            <span class="signin-left"> · {minutes()} min left</span>
          </p>
          <div class="signin-act">
            <Open first={!went()} />
          </div>
          <Show when={help()}>
            <p class="signin-now">
              In ChatGPT, open Settings, then Security, and turn on device code login. In a work account, an administrator turns it on.
            </p>
          </Show>
          <Show when={it()!.id}>
            <Deeper does={help() ? noCode : () => setHelp(true)}>{help() ? "Sign in without a code" : "The page doesn’t take the code"}</Deeper>
          </Show>
        </Match>
        <Match when={why()}>
          <p class="signin-now" classList={{ "signin-bad": it()?.why !== "replaced" }} role="alert">{why()}</p>
          <div class="signin-act">
            <Show when={it()?.why === "expired" && way() === "code"} fallback={
              <button type="button" class="btn btn-primary" disabled={busy()} onClick={() => void begin()}>Try again</button>
            }>
              <button type="button" class="btn btn-primary" disabled={busy()} onClick={() => void byCode()}>New code</button>
            </Show>
          </div>
          <Switch>
            <Match when={it()?.why === "no_codes"}><Deeper does={noCode}>Sign in without a code</Deeper></Match>
            <Match when={way() === "browser" && it()?.state === "failed" && !/^no_/.test(it()?.why ?? "")}><Deeper does={byCode}>Use a code instead</Deeper></Match>
          </Switch>
        </Match>
      </Switch>
    </div>
  );
}
