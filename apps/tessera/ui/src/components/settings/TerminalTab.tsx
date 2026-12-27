// Settings → Privacy & safety → What commands can reach → the terminal: whether the user's own devices may open a terminal on
// this server (off until turned on here), how it is confined, when an
// untouched one closes, and the record of terminals opened lately (who, when,
// where; never what was typed or shown). Machines decide for themselves, on
// that computer (Settings → Devices, this computer's entry). Agents never get a terminal.
import { For, Show, createResource, createSignal } from "solid-js";
import type { TerminalAccess } from "../../proto/TerminalAccess";
import { fullAccessWarning, setTerminalSettings, terminalStatus, type TerminalStatus } from "../../lib/terminal";
import { RpcError } from "../../lib/transport";
import { confirmDialog, errorMessage, toastError } from "../../lib/ui";
import { when } from "../../lib/when";
import { Icon, Spinner, type IconName } from "../icons";
import { Segmented } from "../controls";
import { Row, Scope } from "./kit";
import "../../styles/terminal.css";

const IDLE: { value: string; label: string }[] = [
  { value: "15", label: "15 min" },
  { value: "30", label: "30 min" },
  { value: "60", label: "1 hour" },
  { value: "120", label: "2 hours" },
];

const oldServer = (e: unknown) => e instanceof RpcError && (e.code === "bad_request" || e.code === "not_found") && /unknown|variant|method/i.test(e.message);

function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ""}`.trim();
}

const accessTitle = "Allow server terminals in the Tessera app?";

/** Shared with the terminal tile: changing the server policy is not opening one shell. */
export function confirmTerminalAccess(s: TerminalStatus, access: TerminalAccess): Promise<boolean> {
  if (access === "off") return confirmDialog({
    title: "Turn off server terminals?",
    body: "This stops paired apps from opening server terminals and closes any that are open. Machine terminals are not affected.",
    confirmLabel: "Turn off server terminals",
    danger: true,
  });
  const narrowing = s.settings.access === "full" && access === "sandboxed";
  return confirmDialog({
    title: access === "full" ? "Allow full-access terminals on this server?" : narrowing ? "Require protection for server terminals?" : "Allow sandboxed terminals on this server?",
    body: `This changes the server setting for all paired apps until you change it again. ${access === "full" ? fullAccessWarning(s.sandbox_ok) : narrowing ? "Any open server terminals with full access will close." : "Tessera's own keys and saved passwords stay out of reach in these terminals."}`,
    confirmLabel: access === "full" ? "Allow full access" : narrowing ? "Require sandbox" : "Allow terminals",
    danger: access === "full" || narrowing,
  });
}

export function TerminalTab() {
  const [info, { mutate }] = createResource(() => terminalStatus());
  const [busy, setBusy] = createSignal(false);

  const save = async (s: TerminalStatus, patch: Partial<TerminalStatus["settings"]>) => {
    if (busy()) return;
    setBusy(true);
    try {
      mutate(await setTerminalSettings({ ...s.settings, ...patch }));
    } catch (e) {
      toastError(e, "Couldn't save the server terminal setting");
    } finally {
      setBusy(false);
    }
  };

  const choose = async (s: TerminalStatus, access: TerminalAccess) => {
    if (busy() || access === s.settings.access) return;
    if (await confirmTerminalAccess(s, access)) await save(s, { access });
  };

  const choices = (s: TerminalStatus): { value: TerminalAccess; label: string; icon: IconName; desc: string; disabled?: boolean; warn?: boolean }[] => [
    { value: "off", label: "Off", icon: "shieldCheck", desc: "No terminals. Open ones close." },
    {
      value: "sandboxed",
      label: "Sandboxed",
      icon: "shield",
      desc: s.sandbox_ok ? "Tessera's own keys and saved passwords stay out of reach." : `Needs the command sandbox, which is ${s.sandbox.startsWith("off") ? "off" : "not available"} here.`,
      disabled: !s.sandbox_ok,
    },
    {
      value: "full",
      label: "Full access",
      icon: "shieldOff",
      desc: s.strict ? "Not with the strict sandbox (above)." : "Everything your account here can do, Tessera's own files included.",
      disabled: s.strict,
      warn: true,
    },
  ];

  return (
    <Show
      when={info()}
      fallback={
        <div class="empty-state">
          <Show when={info.error} fallback={<Spinner size={20} />}>
            <span class="empty-icon">
              <Icon name="alertCircle" size={20} />
            </span>
            <p>{oldServer(info.error) ? "This server doesn't have terminals yet. Update Tessera on it to use them." : errorMessage(info.error)}</p>
          </Show>
        </div>
      }
    >
      {(s) => (
        <>
          <Show
            when={s().supported}
            fallback={
              <div class="card">
                <p class="setting-help">Terminals aren't available on Windows servers yet.</p>
              </div>
            }
          >
            <div class="card term-settings">
              <Row id="server-terminal-access" title={accessTitle} col
                help="A command line of your own. Agents never get one."
                details={<p>Open one from <b>New → More → Terminal</b>: with full access, what you type runs with your account's rights on this server. Sandboxed, Tessera's own keys and saved passwords stay out of its reach. Only the device that opened it sees it. Browsers can't open one. Your other computers decide for themselves: Devices, the computer, <b>My terminal access</b>.</p>}>
                <div class="perm-grid wide" role="radiogroup" aria-label={accessTitle} aria-busy={busy()}>
                  <For each={choices(s())}>
                    {(c) => (
                      <button
                        type="button"
                        role="radio"
                        class="perm-card"
                        data-access={c.value}
                        aria-checked={s().settings.access === c.value}
                        classList={{ on: s().settings.access === c.value, yolo: !!c.warn }}
                        disabled={busy() || (!!c.disabled && s().settings.access !== c.value)}
                        onClick={() => void choose(s(), c.value)}
                      >
                        <span class="perm-top">
                          <Icon name={c.icon} size={15} />
                          <span class="perm-label">{c.label}</span>
                          <Show when={s().settings.access === c.value}>
                            <Icon name="check" size={13} class="perm-check" />
                          </Show>
                        </span>
                        <span class="perm-desc">{c.desc}</span>
                      </button>
                    )}
                  </For>
                </div>
              </Row>
              <Show when={s().settings.access !== "off"}>
                <Row title="Close a terminal nobody types in after"
                  details={<p>One in which something runs stays, also with its tile closed or this device off, and for an hour after that ended. With nothing running it closes {Math.round(s().grace_secs / 60)} minutes after its tile or its device went away. All of a device's close when it is signed out.</p>}>
                  <Segmented
                    label="Close a terminal nobody types in after"
                    value={String(s().settings.idle_minutes)}
                    options={IDLE.some((o) => o.value === String(s().settings.idle_minutes)) ? IDLE : [...IDLE, { value: String(s().settings.idle_minutes), label: `${s().settings.idle_minutes} min` }]}
                    onChange={(v) => void save(s(), { idle_minutes: Number(v) })}
                  />
                </Row>
              </Show>
              <Show when={!s().private}>
                <div class="form-error warn">
                  <Icon name="shieldAlert" size={14} />
                  <span>This connection isn't end-to-end encrypted, so terminals can't open over it. The Tessera app always is.</span>
                </div>
              </Show>
            </div>
          </Show>

          <Show when={s().recent.length}>
            <Scope label="Terminals opened lately" />
            <div class="card">
              <ul class="term-recent">
                <For each={s().recent}>
                  {(r) => (
                    <li>
                      <Icon name="terminal" size={14} />
                      <span class="grow">
                        <b>{r.device}</b> on {r.place}
                        <small>
                          {when(r.opened_at, true)} · {r.sandboxed ? "sandboxed" : "full access"}
                          {r.closed_at ? ` · ${minutes(r.closed_at - r.opened_at)} · ${r.ended}` : " · open now"}
                        </small>
                      </span>
                      </li>
                  )}
                </For>
              </ul>
            </div>
          </Show>
        </>
      )}
    </Show>
  );
}
