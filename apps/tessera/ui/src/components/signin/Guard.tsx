// Windows refuses every program an AI starts until the person allowed it there once (Tessera Guard, a Windows
// service). Asked right where it is needed: before Claude is set up, under an answer whose command was refused.
// One press does it in the app on the computer Tessera runs on; every other device says where to press.
import { Match, Show, Switch, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import type { ClaudeCodeInfo } from "../../proto/ClaudeCodeInfo";
import { nodeGuardInstall, nodeStatus } from "../../lib/machineControls";
import { api, state } from "../../lib/store";
import { errorMessage } from "../../lib/ui";
import { Spinner } from "../icons";
import "../../styles/signin.css";

/** How often a device looks whether it was allowed meanwhile, there or here (ms). */
const LOOK = 2500;

export default function Guard(props: {
  /** The Claude account whose panel this stands in. */
  provider?: string;
  /** What to open there before "Allow" is on the page. */
  where: string;
  /** Nothing is missing (any more). `here`: it was allowed with this very button. */
  onDone: (info: ClaudeCodeInfo, here: boolean) => void;
  /** More that helps, beside the button. */
  children?: JSX.Element;
}) {
  const [computer, setComputer] = createSignal<string>();
  /** This is the app on that computer: Windows can ask here. */
  const [here, setHere] = createSignal(false);
  const [asking, setAsking] = createSignal(false);
  const [said, say] = createSignal<string>();
  let pressed = false, over = false;

  const look = async () => {
    const i = await api.claudeCodeStatus(false, props.provider);
    if (over) return true;
    if (i.needs_guard) return setComputer(i.needs_guard), false;
    over = true;
    props.onDone(i, pressed);
    return true;
  };
  onMount(() => {
    void nodeStatus().then((s) => setHere(!!s?.serverHere), () => {}).then(look).catch(() => {});
    const t = setInterval(() => { if (!document.hidden && state.conn.state === "connected") void look().catch(() => {}); }, LOOK);
    onCleanup(() => { over = true; clearInterval(t); });
  });
  const allow = async () => {
    setAsking(pressed = true);
    say(undefined);
    let why: string | undefined;
    try {
      await nodeGuardInstall();
    } catch (e) {
      why = errorMessage(e);
    }
    try {
      if (await look()) return;
    } catch { /* The look that goes on by itself sees it. */ }
    setAsking(false);
    // (tessera's words when the person said no to Windows, or let it wait.)
    say(!why || /wasn't approved/.test(why) ? "Windows didn’t get your permission." : why);
  };

  return (
    <Show when={computer()}>
      <div class="signin signin-allow">
        <p class="signin-now" role="status">
          <Switch fallback="Windows has to let AI run programs on this computer. It asks once.">
            <Match when={!here()}>Windows has to let AI run programs on {computer()} once. {props.where} and press Allow.</Match>
            <Match when={asking()}><Spinner size={13} /> Windows is asking you. Nothing to see? Look in the taskbar.</Match>
            <Match when={said()}>{said()}</Match>
          </Switch>
        </p>
        <Show when={(here() && !asking()) || props.children}>
          <div class="signin-act">
            <Show when={here() && !asking()}>
              <button type="button" class="btn btn-primary" onClick={() => void allow()}>{said() ? "Try again" : "Allow"}</button>
            </Show>
            {props.children}
          </div>
        </Show>
      </div>
    </Show>
  );
}
