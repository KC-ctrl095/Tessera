// One server policy, shared by every receiving device. Presets keep the surface small.
import { For, Show, createResource } from "solid-js";
import type { NotificationPolicy } from "../../proto/NotificationPolicy";
import { call } from "../../lib/store";
import { toastError } from "../../lib/ui";
import { Card, Row } from "./kit";

export function NotificationPolicyCard() {
  const [policy, { mutate }] = createResource(() => call<NotificationPolicy>({ method: "get_notification_policy" }).catch(() => null));
  let saving = false;
  const save = async (patch: Partial<NotificationPolicy>) => {
    const cur = policy();
    if (!cur || saving) return;
    saving = true;
    try { mutate(await call<NotificationPolicy>({ method: "set_notification_policy", params: { policy: { ...cur, ...patch } } })); }
    catch (e) { toastError(e, "Could not save notification choices"); }
    finally { saving = false; }
  };
  const restore = async (key: string, kind?: string) => {
    try { mutate(await call<NotificationPolicy>({ method: "set_notification_source", params: { key, kind, level: null } })); }
    catch (e) { toastError(e, "Could not restore this source"); }
  };
  return <Show when={policy()}>{(p) => <Card>
    <Row title="Phone alerts" col help="Only when you need to act, work you started fails, a real security incident is reported, or you asked for an alert. Finished replies and scheduled checks stay in the digest. Urgent alone does not alert.">
      <select class="input" aria-label="Phone alert preset" style={{ "min-height": "44px" }} value={p().preset || "important"} onChange={(e) => void save({ preset: e.currentTarget.value })}>
        <option value="important">Important only</option><option value="inbox">Inbox only</option>
      </select>
    </Row>
    <Row title="Digest" col help="One quiet summary when there is something new. Uses the server's time zone.">
      <select class="input" aria-label="Digest preset" style={{ "min-height": "44px" }} value={p().hourly ? "hourly" : "daily"} onChange={(e) => void save({ hourly: e.currentTarget.value === "hourly", daily_at: [1080] })}>
        <option value="daily">Daily at 18:00</option><option value="hourly">Hourly</option>
      </select>
    </Row>
    <Show when={p().sources.length}><Row title="Sources you turned down" help="Muted on every device. Restore brings back the usual defaults for future updates." />
      <For each={p().sources}>{(s) => <Row title={s.name} help={`${s.kind === undefined ? "All updates" : s.kind || "Messages"} · ${s.level === "silent" ? "Muted" : "At most Digest"}`}>
        <button type="button" class="btn" onClick={() => void restore(s.key, s.kind)}>Restore</button>
      </Row>}</For>
    </Show>
  </Card>}</Show>;
}
