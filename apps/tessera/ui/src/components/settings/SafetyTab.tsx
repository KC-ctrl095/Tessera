// Settings → Privacy & safety: how much freedom new chats get, then one list,
// each thing once with where it stands: Passwords & keys and What commands can
// reach (pages of their own), whether chats may ask your bots for help, and
// under More the rest: asking before writing elsewhere, encrypted connections,
// what is always out of reach, whiteboard pictures. Only the user changes
// these, from a paired device: agents have no request for them, not even in
// YOLO mode.
import { newChatFreedom, serverPermission, setNewChatFreedom, sharedChatFreedom } from "../../lib/freedom";
import { For, Show, createResource, createSignal, onMount } from "solid-js";
import type { BotHandoff } from "../../proto/BotHandoff";
import type { PermissionMode } from "../../proto/PermissionMode";
import { confirmYolo, permissionInfo } from "../../lib/actions";
import { agentLooks, canCaptureHere, setAgentLooks } from "../../lib/snapshot";
import { api, state } from "../../lib/store";
import { confirmDialog, errorMessage, setSettingsTab } from "../../lib/ui";
import { plural, tildify } from "../../lib/util";
import { GuideLink } from "../Guide";
import { Segmented } from "../controls";
import { Icon, Spinner } from "../icons";
import { sandboxState } from "./CommandsTab";
import { Advanced, Card, PageRow, Row, Scope, SwitchRow, pageWaitsFor } from "./kit";
import { PermissionPresets } from "./PermissionPresets";
import { loadSecurity, oldSecurityServer, passwordsKeptOut, saveSecurity, security, securityBusy, securityError } from "./securityState";
import "../../styles/ux-safe.css";

/** Whether chats may hand work to bots (`bot_handoff`), and what each choice means. */
const HANDOFF: { value: BotHandoff; label: string; help: string }[] = [
  { value: "on", label: "Yes", help: "You're asked first when a bot can do more than the chat." },
  { value: "ask", label: "Ask me", help: "You approve every time, in every chat." },
  { value: "off", label: "No", help: "Chats never ask your bots." },
];
const MORE_TARGETS = ["sec-ask-outside", "sec-e2ee", "sec-board-pictures"];
const permQuestion = "How much freedom should new chats get?";
const handoffQuestion = "Can chats ask your bots for help?";
const HANDOFF_RANK: Record<BotHandoff, number> = { off: 0, ask: 1, on: 2 };

export function SafetyTab() {
  onMount(() => void loadSecurity());
  const [secrets] = createResource(() => api.listSecrets().catch(() => null));
  pageWaitsFor(() => secrets.loading || (!security() && !securityError()));
  const busy = securityBusy;
  const [savingFreedom, setSavingFreedom] = createSignal(false);
  const [freedomFailed, setFreedomFailed] = createSignal(false);
  const capped = () => serverPermission("auto") === "ask";
  const chooseFreedom = async (v: PermissionMode) => {
    if (savingFreedom() || newChatFreedom() === v) return;
    setSavingFreedom(true);
    setFreedomFailed(false);
    try {
      if (await confirmYolo(v, "new chats")) setFreedomFailed(!(await setNewChatFreedom(v)));
    } finally { setSavingFreedom(false); }
  };

  const setHandoff = async (v: BotHandoff) => {
    const i = security()!;
    if (v === i.bot_handoff || busy()) return;
    if (
      HANDOFF_RANK[v] > HANDOFF_RANK[i.bot_handoff ?? "on"] &&
      v === "on" &&
      !(await confirmDialog({
        title: "Let chats ask your bots without asking you?",
        body: "A bot works with its own access, which can be more than the chat's: its saved passwords, computers and freedom. You're still asked when a bot can do more than the chat, except in chats that run without asking.",
        confirmLabel: "Allow",
      }))
    )
      return;
    await saveSecurity("bot_handoff", { bot_handoff: v });
  };

  /** A switch that protects something asks before it goes off. */
  const setAskOutside = async (on: boolean) => {
    if (
      !on &&
      !(await confirmDialog({
        title: "Let the agent change files anywhere?",
        body: "It would write to any folder your account can, without asking first. Tessera's own files stay out of reach.",
        confirmLabel: "Don't ask",
        danger: true,
      }))
    )
      return;
    await saveSecurity("ask_outside", { ask_outside: on });
  };

  const commandsLine = () => {
    const i = security()!;
    return `${sandboxState(i).short}${i.folders.length ? ` · ${plural(i.folders.length, "extra folder", "extra folders")}` : ""}`;
  };
  const secretsLine = () => {
    if (!passwordsKeptOut(security()!)) return "Passwords can reach the AI";
    const n = secrets()?.filter((s) => !s.chat).length;
    return n === undefined ? "Kept out of chats" : `${n} saved · kept out of chats`;
  };

  return (
    <div class="stack sec sec-safety">
      {/* How much freedom new chats get: one choice for all devices (lib/freedom.ts). */}
      <Card>
        <Row id="new-chat-permission" title={permQuestion} col
          help={<>{sharedChatFreedom() === null ? "For new chats on this device." : "For new chats on all your devices."}
            <Show when={capped()}>{" "}This server allows Ask me at most.</Show></>}
          details={<>
            <p>Chats you already have, bots and scheduled tasks keep their own setting. On a server that can't protect commands fully, Default and YOLO work like Ask me. Startup files, blocked actions, machine rules and bot or helper limits can still restrict a chat.</p>
            <p><strong>YOLO.</strong> {permissionInfo("auto").desc}.</p>
          </>}>
          <PermissionPresets label={permQuestion} value={newChatFreedom()} pending={savingFreedom()}
            disabled={!!busy()} onChange={(value) => void chooseFreedom(value)} />
          <Show when={newChatFreedom() === "auto"}><div class="setting-help safe-yolo">{permissionInfo("auto").short}. Use it only for trusted work.</div></Show>
          <Show when={freedomFailed()}><p class="setting-help danger-text" role="alert">Couldn't save. Still showing {permissionInfo(newChatFreedom()).label}.</p></Show>
          <Show when={savingFreedom()}><p class="setting-help" role="status">One moment…</p></Show>
        </Row>
      </Card>

      <Show
        when={security()}
        fallback={
          <div class="empty-state">
            <Show when={securityError()} fallback={<Spinner size={20} />}>
              <span class="empty-icon">
                <Icon name={oldSecurityServer() ? "server" : "alertCircle"} size={20} />
              </span>
              <p>{oldSecurityServer() ? "This server doesn't have these settings yet. Update Tessera on it to manage them here." : errorMessage(securityError())}</p>
            </Show>
          </div>
        }
      >
        {(i) => (
          <>
            <Card class="sec-list">
              <PageRow title="Passwords & keys" help={secretsLine()} warn={!passwordsKeptOut(i())} onOpen={() => setSettingsTab("secrets")} />
              <PageRow title="What commands can reach" help={commandsLine()} warn={sandboxState(i()).tone !== "ok"} onOpen={() => setSettingsTab("commands")} />
              <Show when={i().bot_handoff}>
                {(h) => (
                  <Row id="sec-bots" title={handoffQuestion} help={HANDOFF.find((o) => o.value === h())?.help}
                    details={<p>A bot works with its own access to passwords, computers and files, which can be more than the chat's. In a chat that runs without asking, a bot works without asking too. A bot's own settings can still stop chats from asking it, and bots can ask the bots you allowed there.</p>}>
                    <Segmented<BotHandoff> label={handoffQuestion} value={h()} options={HANDOFF} onChange={(v) => void setHandoff(v)} />
                  </Row>
                )}
              </Show>
            </Card>

            <Advanced label="More protections" openFor={MORE_TARGETS}>
              <Card>
                <SwitchRow
                  id="sec-ask-outside"
                  title="Ask before writing elsewhere?"
                  help="Outside the chat's folder and the folders you allowed."
                  details={<p>YOLO can skip this question. Changes to system and startup files always need your approval, and Tessera's own files stay out of reach.</p>}
                  checked={i().ask_outside}
                  disabled={!!busy()}
                  saving={busy() === "ask_outside"}
                  onChange={(v) => void setAskOutside(v)}
                />
                <Row id="sec-e2ee" title="Encrypted connections" help="Over your network and through a tunnel."
                  details={<p>Connections on the server itself are exempt. Only the server's own settings file (<code>config.toml</code>) can change this.</p>}>
                  <span class="setting-fact" classList={{ "warn-text": !i().require_e2ee }}>{i().require_e2ee ? "Required" : "Not required"}</span>
                </Row>
                <Show when={i().protected.length}>
                  <Row title="Always out of reach of commands" details={
                    <ul class="sec-protected">
                      <For each={i().protected}>{(p) => <li class="mono">{tildify(p, state.server?.home)}</li>}</For>
                    </ul>
                  }>
                    <span class="setting-fact">{plural(i().protected.length, "place", "places")}</span>
                  </Row>
                </Show>
              </Card>
              <Show when={canCaptureHere}>
                <Scope label="This device" />
                <Card>
                  <SwitchRow id="sec-board-pictures" title="Can agents look at whiteboards?"
                    help="Only at one that is on this screen, as a picture."
                    details={<p>Only the whiteboard is captured, when an agent asks for it. No picture is kept on this device.</p>}
                    checked={agentLooks()} onChange={setAgentLooks} />
                </Card>
              </Show>
            </Advanced>
          </>
        )}
      </Show>

      <p class="sec-doc">
        <GuideLink name="security">How the sandbox and passwords work</GuideLink>
      </p>
    </div>
  );
}
