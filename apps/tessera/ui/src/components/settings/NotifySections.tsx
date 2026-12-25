import { For, Show, createResource, createSignal, onCleanup } from "solid-js";
import type { NotificationDelivery } from "../../proto/NotificationDelivery";
import type { DeviceInfo } from "../../proto/DeviceInfo";
import type { UserNotification } from "../../proto/UserNotification";
import { newsLines } from "../../lib/alerts";
import { isCheckAck } from "../../lib/completion";
import { inboxItems, inboxStatus } from "../../lib/inboxState";
import { ROLE, clientOf } from "../../lib/deviceCatalog";
import { describeSchedule } from "../../lib/schedule";
import { call, state } from "../../lib/store";
import { openJobEditor, toastError } from "../../lib/ui";
import { isTauriMobile } from "../../lib/util";
import { when, whenIn } from "../../lib/when";
import { Icon } from "../icons";
import { Toggle } from "../primitives";
import { Card, Row } from "./kit";

/** The server sends this device alerts, or none. */
export const setNotify = (id: string, notify: boolean) => call<DeviceInfo[]>({ method: "set_device_notify", params: { id, notify } });

/** The same choice for the person's other devices, from here. */
export function OtherDevicesCard(props: { devices: DeviceInfo[] | null | undefined; onSaved: (devices: DeviceInfo[]) => void }) {
  const [saving, setSaving] = createSignal(false);
  const set = async (id: string, on: boolean) => {
    if (saving()) return;
    setSaving(true);
    try { props.onSaved(await setNotify(id, on)); }
    catch (e) { toastError(e, "Couldn't save it"); }
    finally { setSaving(false); }
  };
  // (A terminal shows none.)
  const others = () => (props.devices ?? []).filter((d) => !d.current && !["machine", "terminal"].includes(clientOf(d)));
  const ids = () => others().map((d) => d.id);
  const label = (d: DeviceInfo) => (props.devices ?? []).some((x) => x.id !== d.id && x.name === d.name) ? `${d.name} · ${ROLE[clientOf(d)].label}` : d.name;
  return <Show when={ids().length}><Card>
    <Row id="notification-delivery-devices" title="Alerts on your other devices" col>
      <ul class="notify-list">
        <For each={ids()}>{(id) => {
          const d = () => others().find((x) => x.id === id)!;
          return <li>
            <Icon name={ROLE[clientOf(d())].icon} size={16} />
            <span class="grow">
              <span class="name">{label(d())}</span>
              <span class="sub">{d().last_seen ? `Active ${whenIn(d().last_seen!, true)}` : "Never connected"}</span>
            </span>
            <Toggle checked={d().notify} busy={saving()} onChange={(v) => void set(id, v)} label={`Alerts on ${label(d())}`} />
          </li>;
        }}</For>
      </ul>
    </Row>
  </Card></Show>;
}

/** Reminders agents set for later, with a way to cancel them. */
export function ScheduledCard() {
  const [legacy, { mutate }] = createResource(() => inboxStatus() === "unsupported", () =>
    call<UserNotification[]>({ method: "list_notifications" }).catch(() => null));
  const [busy, setBusy] = createSignal<number>();
  const scheduled = () => (inboxStatus() === "unsupported" ? legacy() ?? [] : inboxItems()).filter((n) => !n.sent && !isCheckAck(n.title) && !isCheckAck(n.body));
  // Those that come again and again stand among the scheduled tasks.
  const again = () => state.jobs.filter((j) => j.reminder && j.enabled);
  const answer = () => inboxStatus() === "loading" || legacy.loading ? "Checking…"
    : inboxStatus() === "error" || legacy() === null ? "Couldn't check"
    : scheduled().length || again().length ? undefined : "None";
  const cancel = async (n: UserNotification) => {
    if (busy() !== undefined) return;
    setBusy(n.id);
    try {
      const { cancelReminder } = await import("../../lib/notificationInbox");
      await cancelReminder(n.id);
      mutate((l) => l?.filter((x) => x.id !== n.id));
    } catch (e) { toastError(e, "Couldn't cancel the reminder"); }
    finally { setBusy(undefined); }
  };
  return <Card>
    <Row id="notification-reminders" title="Upcoming reminders" answer={answer()} col>
      <Show when={scheduled().length || again().length}>
        <ul class="notify-list">
          <For each={again()}>{(j) => <li>
            <Icon name="clock" size={16} />
            <span class="grow">
              <span class="name">{j.name}</span>
              <span class="sub">{describeSchedule(j.schedule)}</span>
            </span>
            <button type="button" class="btn" aria-label={`Change “${j.name}”`} onClick={() => openJobEditor(j)}>Change</button>
          </li>}</For>
          <For each={scheduled()}>{(n) => <li>
            <Icon name="clock" size={16} />
            <span class="grow">
              <span class="name">{newsLines(n).says.replace(/^Reminder: /, "")}</span>
              <span class="sub">{when(n.due_at, true)} · {newsLines(n).who}</span>
            </span>
            <button type="button" class="btn" aria-label={`Cancel “${n.title}”`} disabled={busy() !== undefined} onClick={() => void cancel(n)}>Cancel</button>
          </li>}</For>
        </ul>
      </Show>
    </Row>
  </Card>;
}

/**
 * A test alert: on this device, or from the server to all of them, the whole way a real one takes. What came of it
 * is one line. `show`: an app shows its own, also with Tessera in front (where the server's is a line at the top).
 */
export function SendTest(props: { on: boolean; show?: () => Promise<unknown> }) {
  const [busy, setBusy] = createSignal(false);
  const [said, setSaid] = createSignal<string>();
  const [test, setTest] = createSignal<{ id: number; here: boolean; wait: string }>();
  const [reports, { refetch }] = createResource(test, (t) => call<NotificationDelivery[]>({ method: "notification_deliveries", params: { id: t.id } }).catch(() => []));
  const result = () => {
    const t = test();
    if (!t) return said();
    const on = [...new Set((reports.latest ?? []).filter((d) => d.delivered).map((d) => d.name))];
    if (!on.length) return t.wait;
    if (t.here) return "It arrived.";
    const more = on.length > 3 ? `${on.length - 2} more` : on.length > 1 && on.pop();
    return `Arrived on ${on.slice(0, 2).join(", ")}${more ? ` and ${more}` : ""}.`;
  };
  const timer = setInterval(() => { if (test()) void refetch(); }, 2000);
  onCleanup(() => clearInterval(timer));
  const send = async (here: boolean, delay_secs = 0) => {
    setTest(undefined);
    setSaid(undefined);
    if (here && !props.on) return setSaid("Alerts are off on this device.");
    setBusy(true);
    try {
      if (here && !delay_secs && props.show) {
        await props.show();
        setSaid("Shown on this device.");
      } else {
        const n = await call<UserNotification>({ method: "test_notification", params: { delay_secs, here } });
        setTest({ id: n.id, here, wait: delay_secs ? "It comes in a minute. You can close Tessera." : "On its way…" });
      }
    } catch (e) { toastError(e, "Couldn't send a test"); }
    finally { setBusy(false); }
  };
  return <Row id="notification-test" title="Send a test" help={<span role="status">{result()}</span>}>
    <div class="notify-tests">
      <button type="button" class="btn" disabled={busy()} onClick={() => void send(true)}>This device</button>
      <Show when={isTauriMobile}><button type="button" class="btn" disabled={busy()} onClick={() => void send(true, 60)}>In a minute</button></Show>
      <button type="button" class="btn" disabled={busy()} onClick={() => void send(false)}>All devices</button>
    </div>
  </Row>;
}
