// Settings → Connection: which server this app talks to, and how devices reach it at home and away.
import { For, Show, createSignal } from "solid-js";
import { activeServer, isLocalEndpoint, switchServer } from "../../lib/app";
import { removeServer } from "../../lib/savedServers";
import { backend } from "../../lib/backend";
import { state } from "../../lib/store";
import { confirmDialog, setSettingsTab, toastError } from "../../lib/ui";
import { plural } from "../../lib/util";
import { SecurityNote } from "../ConnectionDetails";
import { Icon } from "../icons";
import { LanToggle, RemoteAccessPanel, WebAccessPanel } from "../RemoteAccess";
import { ServerForm } from "../Onboarding";
import { Advanced, Card, Scope } from "./kit";
import "../../styles/ux-start.css";

export function ServersTab() {
  const [editing, setEditing] = createSignal<string | null>(null);
  const [adding, setAdding] = createSignal(false);
  const servers = () => state.config?.servers ?? [];

  const remove = async (id: string, name: string) => {
    const ok = await confirmDialog({
      title: backend.sameOrigin ? "Sign this browser out?" : `Forget ${name} on this device?`,
      body: backend.sameOrigin ? "You'll need a new pairing code to use Tessera here again." : "This removes the saved connection here, not the server or its device list. To revoke access, use Settings → Devices from another paired device.",
      confirmLabel: backend.sameOrigin ? "Sign out" : "Forget on this device",
      danger: true,
    });
    if (!ok) return;
    try {
      await removeServer(id);
      if (!state.config?.servers.length) setSettingsTab(null);
    } catch (e) {
      toastError(e);
    }
  };

  return (
    <div class="stack ux-start-connection">
      <Scope label="This device" />
      <For each={servers().map((s) => s.id)}>
        {(id) => {
          const s = () => servers().find((entry) => entry.id === id)!;
          const active = () => activeServer()?.id === id;
          return (
            <Card class="server-card">
              <Show when={editing() !== id} fallback={<ServerForm mode="edit" initial={s()} onDone={() => setEditing(null)} onCancel={() => setEditing(null)} />}>
                <div class="server-line">
                  <div class="grow">
                    <div class="strong">
                      <span class="conn-dot" data-state={active() ? state.conn.state : "disconnected"} />
                      {s().name}{" "}
                      <Show when={active()}>
                        <span class="badge badge-accent">In use</span>
                      </Show>
                    </div>
                    <div class="muted small">
                      As “{s().deviceName}”
                      <Show when={Object.keys(s().headers).length}> · {plural(Object.keys(s().headers).length, "extra header", "extra headers")}</Show>
                      <Show when={active() && state.server}> · Tessera {state.server!.version}</Show>
                    </div>
                  </div>
                  <Show when={!active()}>
                    <button type="button" class="btn" onClick={() => switchServer(id)}>
                      Connect
                    </button>
                  </Show>
                  <Show when={!backend.sameOrigin}>
                    <button type="button" class="icon-btn" aria-label={`Edit addresses for ${s().name}`} data-tip="Edit addresses" onClick={() => setEditing(id)}>
                      <Icon name="pencil" size={15} />
                    </button>
                  </Show>
                  <button type="button" class="btn" classList={{ "btn-danger": !backend.sameOrigin }} aria-label={backend.sameOrigin ? "Sign this browser out" : `Forget ${s().name} on this device`} onClick={() => remove(id, s().name)}>
                    {backend.sameOrigin ? "Sign out" : "Forget"}
                  </button>
                </div>
                <Show when={active() && state.conn.state === "connected"}><SecurityNote /></Show>
                <Show when={!backend.sameOrigin}>
                  <Advanced label="Saved addresses">
                    <ul class="endpoint-list">
                      <For each={s().endpoints}>
                        {(ep) => (
                          <li classList={{ active: state.conn.endpoint === ep && active() }}>
                            <Icon name={isLocalEndpoint(ep) ? "home" : "cloud"} size={13} />
                            <span class="grow ellipsis">{ep}</span>
                            <Show when={state.conn.endpoint === ep && active()} fallback={<span class="ep-kind">{isLocalEndpoint(ep) ? "At home" : "Away"}</span>}>
                              <span class="badge badge-accent">in use</span>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Advanced>
                </Show>
              </Show>
            </Card>
          );
        }}
      </For>
      <Show when={state.ready}>
        <Scope label="Home network" />
        <Card><LanToggle /></Card>
        <Scope label="Away from home" id="away-access-title" />
        <section id="away-access" tabIndex={-1} aria-labelledby="away-access-title">
          <RemoteAccessPanel onPair={() => setSettingsTab("devices")} />
        </section>
        <Scope label="Web browsers" />
        <Card><WebAccessPanel /></Card>
      </Show>
      <Show when={!backend.sameOrigin}>
        <Show
          when={adding()}
          fallback={
            <div>
              <button type="button" class="btn" onClick={() => setAdding(true)}>
                <Icon name="plus" size={15} /> Add another server
              </button>
            </div>
          }
        >
          <Card class="form-card">
            <ServerForm mode="pair" onDone={() => setAdding(false)} onCancel={() => setAdding(false)} />
          </Card>
        </Show>
      </Show>
    </div>
  );
}
