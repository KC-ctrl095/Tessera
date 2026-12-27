// Settings → Privacy & safety → What commands can reach: the sandbox around the
// agent's commands (how complete it is here, and the choice), the folders it may
// change or only read besides each chat's own, and the terminal on this server
// (the user's own command line; agents never get one).
import { For, Show, onMount } from "solid-js";
import type { FolderAccess } from "../../proto/FolderAccess";
import type { SandboxMode } from "../../proto/SandboxMode";
import type { SecurityInfo } from "../../proto/SecurityInfo";
import { state } from "../../lib/store";
import { browseDir, confirmDialog, errorMessage } from "../../lib/ui";
import { tildify } from "../../lib/util";
import { Icon, Spinner, type IconName } from "../icons";
import { CopyButton } from "../primitives";
import { Segmented } from "../controls";
import { loadSecurity, oldSecurityServer, saveSecurity, security, securityBusy, securityError } from "./securityState";
import { Row, Scope, pageWaitsFor } from "./kit";
import { TerminalTab } from "./TerminalTab";

const MODES: { value: SandboxMode; label: string; icon: IconName; desc: string }[] = [
  { value: "auto", label: "Automatic", icon: "shieldCheck", desc: "Recommended. Without a full sandbox, commands ask first." },
  { value: "strict", label: "Strict", icon: "lock", desc: "Without a full sandbox, commands don't run." },
  { value: "off", label: "Off", icon: "shieldOff", desc: "Commands could read Tessera's keys and chats." },
];

/** Whether commands are kept in, in plain words (`short`: on the row that leads here). How it is done stands in `how`. */
export function sandboxState(i: SecurityInfo): { icon: IconName; tone: "ok" | "warn" | "bad"; short: string; title: string; detail: string; how: string } {
  const raw = /\(([\s\S]*)\)\s*$/.exec(i.sandbox_status)?.[1] ?? "";
  const how = raw.charAt(0).toUpperCase() + raw.slice(1);
  const asks = "Every command asks first, even in chats set to YOLO.";
  if (i.sandbox === "off") return { icon: "shieldOff", tone: "bad", short: "Sandbox off", title: "The sandbox is off", detail: "Commands run with all your access.", how };
  if (/^on\b/i.test(i.sandbox_status) && i.sandbox_complete)
    return { icon: "shieldCheck", tone: "ok", short: "Sandbox on", title: "Commands run in a sandbox", detail: "They can't reach Tessera's keys, logins or chats.", how };
  if (/^(on|partial)\b/i.test(i.sandbox_status))
    return { icon: "shield", tone: "warn", short: "Sandbox incomplete", title: "The full sandbox isn't available", detail: i.sandbox === "auto" ? asks : "Commands don't run: Strict needs the full sandbox.", how };
  return {
    icon: "shieldAlert",
    tone: "bad",
    short: "No sandbox",
    title: i.sandbox === "strict" ? "Commands can't run: no sandbox on this system" : "No sandbox on this system",
    detail: i.sandbox === "auto" ? asks : "Commands can't run.",
    how,
  };
}

/** A hint with `commands` in backticks: the commands become copyable code. */
function Hint(props: { text: string }) {
  const parts = () => props.text.split(/(`[^`]+`)/g).filter(Boolean);
  return (
    <span>
      <For each={parts()}>
        {(p) =>
          p.startsWith("`") ? (
            <span class="sec-cmd">
              <code>{p.slice(1, -1)}</code>
              <CopyButton text={() => p.slice(1, -1)} label="Copy command" size={13} class="sm" />
            </span>
          ) : (
            p
          )
        }
      </For>
    </span>
  );
}

export function CommandsTab() {
  onMount(() => void loadSecurity());
  pageWaitsFor(() => !security() && !securityError());
  const busy = securityBusy;
  const home = () => state.server?.home;
  const tilde = (p: string) => tildify(p, home());

  const setMode = async (mode: SandboxMode) => {
    const i = security()!;
    if (mode === i.sandbox || busy()) return;
    if (
      mode === "off" &&
      !(await confirmDialog({
        title: "Turn the sandbox off?",
        body:
          "The agent's commands would run with all your access: they could read Tessera's keys and logins, your other chats and its settings. " +
          "Only turn it off if a tool you need can't work inside it, and turn it back on afterwards.",
        confirmLabel: "Turn off the sandbox",
        danger: true,
      }))
    )
      return;
    if (
      mode === "strict" &&
      !i.sandbox_complete &&
      !(await confirmDialog({
        title: "Use strict mode?",
        body: /^partial\b/i.test(i.sandbox_status)
          ? "This system only supports part of the sandbox, so the agent won't be able to run commands until the rest is available."
          : "This system can't sandbox commands, so the agent won't be able to run any.",
        confirmLabel: "Use strict mode",
      }))
    )
      return;
    await saveSecurity("sandbox", { sandbox: mode });
  };

  const setFolders = async (folders: FolderAccess[]) => {
    if (!busy()) await saveSecurity("folders", { folders });
  };
  // All of the user's files at once deserves a second look (the server refuses "/" itself, and says why).
  const broad = (path: string) => path !== "/" && !!home() && (path === home() || home()!.startsWith(path + "/"));
  const mayChange = async (path: string) =>
    !broad(path) ||
    (await confirmDialog({
      title: path === home() ? "Let the agent change your whole home folder?" : `Let the agent change everything in ${path}?`,
      body: `${path}: it could edit or delete any of your files there without asking. Tessera's own files stay out of reach. A project folder is usually enough.`,
      confirmLabel: "Allow",
      danger: true,
    }));
  const addFolder = async () => {
    const path = await browseDir(home() ?? "/", "A folder for the agent");
    if (!path) return;
    const i = security()!;
    const clean = path.replace(/\/+$/, "") || "/";
    if (i.folders.some((f) => f.path === clean)) return;
    await setFolders([...i.folders, { path: clean, write: false }]);
  };
  const setAccess = async (f: FolderAccess, write: boolean) => {
    if (f.write === write || (write && !(await mayChange(f.path)))) return;
    await setFolders(security()!.folders.map((x) => (x.path === f.path ? { ...x, write } : x)));
  };

  return (
    <div class="stack sec">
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
        {(i) => {
          const st = () => sandboxState(i());
          return (
            <>
              {/* The sandbox */}
              <div class="card" id="sec-sandbox" tabIndex={-1} role="group" aria-label="Command protection on this server">
                <div class="sec-mode" data-tone={st().tone}>
                  <Row title={st().title} help={<span role="status">{st().detail}</span>} col
                    details={<>
                      <Show when={st().how}><p>{st().how}.</p></Show>
                      <p>Off removes the sandbox around commands. The rules for the agent's own file tools stay.</p>
                    </>}>
                    <Show when={i().sandbox !== "off" && !i().sandbox_complete && i().sandbox_hint}><p class="setting-help sec-hint"><Hint text={i().sandbox_hint!} /></p></Show>
                    <div class="perm-grid wide" role="radiogroup" aria-label="Command protection on this server">
                      <For each={MODES}>
                        {(m) => (
                          <button
                            type="button"
                            role="radio"
                            class="perm-card"
                            aria-checked={i().sandbox === m.value}
                            classList={{ on: i().sandbox === m.value, yolo: m.value === "off" }}
                            disabled={!!busy()}
                            onClick={() => void setMode(m.value)}
                          >
                            <span class="perm-top">
                              <Icon name={m.icon} size={15} />
                              <span class="perm-label">{m.label}</span>
                              <Show when={i().sandbox === m.value}>
                                <Icon name="check" size={13} class="perm-check" />
                              </Show>
                            </span>
                            <span class="perm-desc">{m.desc}</span>
                          </button>
                        )}
                      </For>
                    </div>
                  </Row>
                </div>
              </div>

              {/* Folders */}
              <Scope label="Folders" />
              <div class="card">
                <Row id="extra-server-folders" title="Extra folders" help="On this server, besides each chat's own."
                  details={<p>Chat permissions and protected files still count in them. While the sandbox is off, this list doesn't limit where commands can go.</p>}>
                  <button type="button" class="btn" disabled={!!busy()} onClick={() => void addFolder()}>
                    <Show when={busy() === "folders"} fallback={<Icon name="plus" size={14} />}>
                      <Spinner size={13} />
                    </Show>
                    Add a folder
                  </button>
                </Row>
                <ul class="sec-folders">
                  <li class="sec-folder fixed">
                    <Icon name="folder" size={15} />
                    <span class="sec-folder-path">The chat's own folder</span>
                    <span class="sec-folder-note">Read &amp; write</span>
                  </li>
                  <For each={i().folders}>
                    {(f) => (
                      <li class="sec-folder">
                        <Icon name="folder" size={15} />
                        <span class="sec-folder-path mono" title={f.path}>
                          {f.path === home() ? "Your whole home folder" : tilde(f.path)}
                        </span>
                        <Segmented
                          value={f.write ? "rw" : "ro"}
                          options={[
                            { value: "ro", label: "Read only" },
                            { value: "rw", label: "Read & write" },
                          ]}
                          onChange={(v) => void setAccess(f, v === "rw")}
                          label={`Access to ${tilde(f.path)}`}
                          class="sm"
                        />
                        <button
                          type="button"
                          class="icon-btn sm danger"
                          aria-label={`Remove ${tilde(f.path)}`}
                          data-tip="Remove"
                          disabled={!!busy()}
                          onClick={() => void setFolders(i().folders.filter((x) => x.path !== f.path))}
                        >
                          <Icon name="x" size={14} />
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </>
          );
        }}
      </Show>

      {/* The terminal on this server (the user's own) */}
      <Scope label="Terminal" id="set-terminal" />
      <TerminalTab />
    </div>
  );
}
