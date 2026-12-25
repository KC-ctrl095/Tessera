// What this device shows, and what the server sends to all of them.
import { Show, createResource, createSignal, onCleanup, onMount } from "solid-js";
import { BROWSER_KEY, browserNotificationsOn } from "../../lib/alerts";
import { errorMessage, toastError } from "../../lib/ui";
import { isTauri, isTauriMobile, lsSet } from "../../lib/util";
import { notificationsGet, notificationsOpenSettings, notificationsRequestPermission, notificationsSet, notificationsTest, type NotificationSettings } from "../../lib/native";
import { api, call } from "../../lib/store";
import type { NotificationPolicy } from "../../proto/NotificationPolicy";
import { NotificationPolicyCard, QuietAtNight, policyWriter } from "./NotificationPolicyCard";
import { OtherDevicesCard, ScheduledCard, SendTest, setNotify } from "./NotifySections";
import { Advanced, Card, Row, Scope, SwitchRow, pageWaitsFor } from "./kit";
import "../../styles/ux-alert.css";

const BROWSER = !isTauri && "Notification" in window;

export function NotificationsTab() {
  const [devices, { mutate: updateDevices }] = createResource(() => api.listDevices().catch(() => null));
  const [policy, { mutate: updatePolicy }] = createResource(() => call<NotificationPolicy>({ method: "get_notification_policy" }).catch(() => null));
  const writer = policyWriter(policy, updatePolicy);
  const [st, { mutate, refetch }] = createResource(() => isTauri ? notificationsGet() : null);
  pageWaitsFor(() => devices.loading || policy.loading || st.loading);
  const [browser, setBrowser] = createSignal({ on: BROWSER && browserNotificationsOn(), permission: BROWSER ? Notification.permission : "denied" });
  const [saving, setSaving] = createSignal(false);
  const local = () => st.error ? undefined : st();
  const me = () => devices()?.find((d) => d.current);
  const permission = () => isTauri ? local()?.permission : browser().permission;
  const on = () => permission() === "granted" && !!(isTauri ? local()?.enabled : browser().on) && me()?.notify !== false;
  const blocked = () => permission() === "denied";
  const look = () => {
    if (isTauri) { if (!document.hidden && !saving()) void refetch(); }
    else if (BROWSER) setBrowser({ on: browserNotificationsOn(), permission: Notification.permission });
  };
  onMount(() => {
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    onCleanup(() => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    });
  });
  const busy = async (f: () => Promise<unknown>) => {
    if (saving()) return;
    setSaving(true);
    try { await f(); }
    catch (e) { toastError(e, "Couldn't save it"); }
    finally { setSaving(false); }
  };
  const save = async (patch: Partial<NotificationSettings>) => {
    const { permission, keepAliveAvailable, batteryOptimized, ...settings } = local()!;
    mutate(await notificationsSet({ ...settings, ...patch }));
  };
  /** Everything in the way on the way here goes with it: the system's question, and what the server was told. */
  const turn = (v: boolean) => void busy(async () => {
    if (isTauri) {
      if (v && permission() === "prompt" && mutate(await notificationsRequestPermission())!.permission !== "granted") return;
      await save({ enabled: v, approvals: true, errors: true, jobs: true, subagents: false });
    } else {
      lsSet(BROWSER_KEY, v && (await Notification.requestPermission()) === "granted");
      look();
      if (v && !browser().on) return;
    }
    if (v && me()?.notify === false) updateDevices(await setNotify(me()!.id, true));
  });
  const help = () => {
    if (st.error) return errorMessage(st.error);
    if (!isTauri) return !BROWSER ? "This browser can't show alerts." : blocked() ? "Blocked in this browser's settings for this site." : "While Tessera is open in a tab.";
    return blocked() ? "Blocked in this device's settings." : undefined;
  };
  const systemSettings = () => void notificationsOpenSettings().catch((e) => toastError(e));
  return (
    <div class="stack ux-alert-settings">
      <Scope label="This device" />
      <Card>
        <SwitchRow id="device-notifications" title="Alerts on this device" help={help()} checked={on()} saving={saving()}
          disabled={blocked() || (isTauri && !local())} onChange={turn} />
        <Show when={blocked() && isTauriMobile}>
          <button type="button" class="btn notify-system" onClick={systemSettings}>Open system settings</button>
        </Show>
        <SendTest on={on()} show={isTauri ? () => notificationsTest().then(mutate) : undefined} />
      </Card>
      <Scope label="All devices" />
      <NotificationPolicyCard writer={writer} loading={policy.loading} />
      {/* What is above it grows when it arrives. */}
      <Show when={policy.state !== "pending"}>
        <Advanced label="More" openFor={["notification-sound", "notification-delivery-devices", "notification-reminders"]}>
          <Show when={local()}>{(n) => <Card>
            <SwitchRow title="Show message previews" help="Never of private chats." checked={n().previews} onChange={(v) => void busy(() => save({ previews: v }))} />
            <Show when={isTauriMobile && !blocked()}>
              <Row id="notification-sound" title="Alert sound"><button type="button" class="btn" onClick={systemSettings}>Open system settings</button></Row>
            </Show>
            <Show when={n().keepAliveAvailable}>
              <SwitchRow title="Faster alerts while working" checked={n().keepAlive !== "off"}
                help="Stays connected for up to five minutes after you leave the app while a chat works. Otherwise Android checks about every 15 minutes."
                onChange={(v) => void busy(() => save({ keepAlive: v ? "while_busy" : "off" }))} />
              {/* A server from before it had quiet hours: the phone keeps its own. */}
              <Show when={!policy()}>
                <QuietAtNight on={n().quiet} from={n().quietFrom} to={n().quietTo}
                  onChange={(v) => void busy(() => save({ quiet: v.on ?? n().quiet, quietFrom: v.from ?? n().quietFrom, quietTo: v.to ?? n().quietTo }))} />
              </Show>
            </Show>
          </Card>}</Show>
          <OtherDevicesCard devices={devices()} onSaved={updateDevices} />
          <ScheduledCard />
        </Advanced>
      </Show>
    </div>
  );
}
