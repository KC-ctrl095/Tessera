// Settings → Notifications: what this device tells you about when Tessera isn't in front.
import { For, Show, createResource } from "solid-js";
import { toastError } from "../../lib/ui";
import { isTauri, isTauriMobile } from "../../lib/util";
import { Icon } from "../icons";
import {
  notificationsGet,
  notificationsOpenSettings,
  notificationsSet,
  notificationsTest,
  type NotificationSettings,
  type NotificationsState,
} from "../../lib/native";
import { Toggle } from "../primitives";
import { NotificationPolicyCard } from "./NotificationPolicyCard";
import { AgentMessagesCard, BrowserNotificationsCard, ScheduledCard, SendTest } from "./NotifySections";
import { Card, LoadingBlock, Row, ThisDevice } from "./kit";

export function NotificationsTab() {
  // A browser: agents' messages only (the rest needs the app).
  if (!isTauri)
    return (
      <div class="stack">
        <BrowserNotificationsCard />
        <NotificationPolicyCard />
        <AgentMessagesCard />
        <ScheduledCard />
        <SendTest />
      </div>
    );
  const [st, { mutate }] = createResource(() => notificationsGet());
  const settingsOf = (x: NotificationsState): NotificationSettings => ({
    enabled: x.enabled,
    approvals: x.approvals,
    finished: x.finished,
    subagents: x.subagents,
    jobs: x.jobs,
    errors: x.errors,
    previews: x.previews,
    keepAlive: x.keepAlive,
    quiet: x.quiet,
    quietFrom: x.quietFrom,
    quietTo: x.quietTo,
  });
  const save = async (patch: Partial<NotificationSettings>) => {
    const cur = st();
    if (!cur) return;
    mutate({ ...cur, ...patch });
    try {
      // The shell asks for permission when notifications are turned on.
      const next = await notificationsSet({ ...settingsOf(cur), ...patch });
      if (next) mutate(next);
    } catch (e) {
      mutate(cur);
      toastError(e, "Could not save");
    }
  };
  const run = async (f: () => Promise<NotificationsState | null>, what: string) => {
    try {
      const next = await f();
      if (next) mutate(next);
    } catch (e) {
      toastError(e, what);
    }
  };
  const KEEP: { value: NotificationSettings["keepAlive"]; label: string; help: string }[] = [
    { value: "while_busy", label: "Briefly while a chat is running (recommended)", help: "Keeps live alerts for up to 5 minutes after you leave, then hands over to Android's background checks." },
    { value: "off", label: "Off", help: "No live background connection. Android still checks for alerts about every 15 minutes, sometimes later in deep sleep." },
  ];
  return (
    <Show when={st()} fallback={<LoadingBlock error={st.error} />}>
      {(n) => (
        <div class="stack">
          <Show when={n().permission === "denied"}>
            <div class="form-error warn">
              <Icon name="alert" size={14} />
              <span>
                Notifications are turned off for Tessera in the system settings.{" "}
                <Show when={isTauriMobile}>
                  <button type="button" class="link-btn" onClick={() => void notificationsOpenSettings().catch((e) => toastError(e))}>
                    Open notification settings
                  </button>
                </Show>
              </span>
            </div>
          </Show>
          <Card>
            <Row
              title="Notifications"
              col
              help={
                <>
                  <ThisDevice /> Approvals, things you asked to hear about, and replies that finish while you're away. No progress or helper alerts.
                </>
              }
            >
              <select
                class="input"
                style={{ width: "auto", "min-height": "44px", "max-width": "100%" }}
                aria-label="Notifications"
                value={!n().enabled ? "off" : n().finished ? "on" : "needed"}
                onChange={(e) => void save({ enabled: e.currentTarget.value !== "off", finished: e.currentTarget.value === "on", approvals: true, errors: true, jobs: true, subagents: false })}
              >
                <option value="on">On</option>
                <option value="needed">Only when I'm needed</option>
                <option value="off">Off</option>
              </select>
            </Row>
          </Card>
          <NotificationPolicyCard />
          <Show when={n().enabled}>
            <AgentMessagesCard />
            <Card>
              <Row
                title="Show message previews"
                help={
                  <>
                    <ThisDevice /> Message content stays hidden unless you turn this on. Private chats always stay hidden.
                  </>
                }
              >
                <Toggle checked={n().previews} onChange={(v) => void save({ previews: v })} label="Show message previews" />
              </Row>
            </Card>
            <ScheduledCard />
            <Show when={n().keepAliveAvailable}>
              <Card>
                <div class="setting-row stacked">
                  <div class="setting-text">
                    <div class="setting-title">Stay connected in the background</div>
                    <div class="setting-help">A brief live connection, then battery-friendly background checks. Deep sleep can delay alerts.</div>
                  </div>
                  <div class="keep-choices" role="radiogroup" aria-label="Stay connected in the background">
                    <For each={KEEP}>
                      {(o) => (
                        <button
                          type="button"
                          role="radio"
                          class="choice-card"
                          classList={{ on: n().keepAlive === o.value }}
                          aria-checked={n().keepAlive === o.value}
                          onClick={() => void save({ keepAlive: o.value })}
                        >
                          <span class="choice-label">{o.label}</span>
                          <span class="choice-desc">{o.help}</span>
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </Card>
            </Show>
          </Show>
          <SendTest here={() => void run(notificationsTest, "Could not send a test notification")} />
        </div>
      )}
    </Show>
  );
}
