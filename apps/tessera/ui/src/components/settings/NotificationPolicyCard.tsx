// What alerts, when, and what doesn't: one choice on the server for every device.
import { For, Show, createResource, createSignal } from "solid-js";
import type { NotificationPolicy } from "../../proto/NotificationPolicy";
import { call } from "../../lib/store";
import { toastError } from "../../lib/ui";
import { Icon } from "../icons";
import { Toggle } from "../primitives";
import { Card, Row } from "./kit";

const hereZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const minute = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** One change goes after the other, and the last one counts: a time is typed in several steps. */
export function policyWriter(saved: () => NotificationPolicy | null | undefined, onSaved: (p: NotificationPolicy) => void) {
  const [ahead, setAhead] = createSignal<Partial<NotificationPolicy>>({});
  const [unmuting, setUnmuting] = createSignal(false);
  let busy = false;
  const save = async (patch: Partial<NotificationPolicy>) => {
    // The times are by the clock of the person, not of the computer the server runs on.
    setAhead((p) => ({ ...p, ...patch, time_zone: hereZone() }));
    if (busy) return;
    busy = true;
    try {
      for (let sent; sent !== ahead(); ) {
        sent = ahead();
        onSaved(await call<NotificationPolicy>({ method: "set_notification_policy", params: { policy: { ...saved()!, ...sent } } }));
      }
    } catch (e) { toastError(e, "Couldn't save it"); }
    busy = false;
    setAhead({});
  };
  const unmute = async (key: string, kind?: string) => {
    setUnmuting(true);
    try {
      onSaved(await call<NotificationPolicy>({ method: "set_notification_source", params: { key, kind, level: null } }));
      void import("../../lib/notificationInbox").then((m) => m.refreshInbox());
    } catch (e) { toastError(e, "Couldn't unmute it"); }
    setUnmuting(false);
  };
  return { policy: () => { const p = saved(); return p && { ...p, ...ahead() }; }, save, unmute, unmuting };
}

/** A time of day, chosen freely. */
function Time(props: { label: string; at: string; off?: boolean; onChange: (at: string) => void }) {
  return <input type="time" class="input" aria-label={props.label} value={props.at} disabled={props.off} onChange={(e) => {
    const at = e.currentTarget.value;
    if (at) props.onChange(at);
    else e.currentTarget.value = props.at;
  }} />;
}

/** Its times stand there while it is off too: nothing moves when it is switched. `zone`: whose clock it goes by, where
 *  that isn't this device's. */
export function QuietAtNight(props: { on: boolean; from: string; to: string; zone?: string; onChange: (p: { on?: boolean; from?: string; to?: string }) => void }) {
  return <Row id="notification-quiet-hours" title="Quiet at night" answer={props.on ? props.zone : undefined}
    help="Reminders and urgent alerts still come. The rest is there in the morning.">
    <Toggle label="Quiet at night" checked={props.on} onChange={(on) => props.onChange({ on })} />
    <div class="notify-times">
      <Time label="From" at={props.from} off={!props.on} onChange={(from) => props.onChange({ from })} />
      <span class="notify-until">until <Time label="Until" at={props.to} off={!props.on} onChange={(to) => props.onChange({ to })} /></span>
    </div>
  </Row>;
}

export function NotificationPolicyCard(props: { writer: ReturnType<typeof policyWriter>; loading: boolean }) {
  const { policy, save, unmute, unmuting } = props.writer;
  const [kind] = createResource(() => policy()?.sources.some((s) => s.kind != null), () => import("../../lib/notificationInbox").then((m) => m.notificationKind));
  const nothing = () => policy()?.preset === "inbox";
  const zone = () => { const z = policy()?.time_zone; return z && z !== hereZone() ? `${z.split("/").pop()!.replaceAll("_", " ")} time` : undefined; };
  const times = () => policy()!.daily_at.length ? policy()!.daily_at : [18 * 60];
  return <Card>
    <Row id="notification-policy" title="What can alert me?"
      answer={policy() ? undefined : props.loading ? "Checking…" : "Update your Tessera server to choose this."}
      help={policy() && (nothing() ? "Not even when it needs you." : "When it needs you, when work fails, and what you asked to hear.")}>
      <Show when={policy()}>
        <select class="input" aria-label="What can alert me?" value={nothing() ? "inbox" : "important"} onChange={(e) => void save({ preset: e.currentTarget.value })}>
          <option value="important">Important things</option><option value="inbox">Nothing</option>
        </select>
      </Show>
    </Row>
    <Show when={policy()}>{(p) => <>
      <QuietAtNight on={p().quiet} from={clock(p().quiet_from)} to={clock(p().quiet_to)} zone={zone()}
        onChange={(v) => void save({ quiet: v.on ?? p().quiet, quiet_from: v.from ? minute(v.from) : p().quiet_from, quiet_to: v.to ? minute(v.to) : p().quiet_to })} />
      <Row id="notification-digest" title="Daily summary" answer={p().hourly ? undefined : zone()} help="What didn't alert you, all in one. None when there is nothing new.">
        <div class="notify-times">
          <select class="input" aria-label="How often the summary comes" value={p().hourly ? "hourly" : "daily"} onChange={(e) => void save({ hourly: e.currentTarget.value === "hourly" })}>
            <option value="daily">Every day at</option><option value="hourly">Every hour</option>
          </select>
          <Show when={!p().hourly}>
            <For each={times().map((_, i) => i)}>{(i) => <Time label="Time of the daily summary" at={clock(times()[i])} onChange={(at) => void save({ daily_at: times().map((m, n) => (n === i ? minute(at) : m)) })} />}</For>
          </Show>
        </div>
      </Row>
      <Row id="notification-source-rules" title="Muted" answer={p().sources.length ? undefined : "Nothing"} col>
        <Show when={p().sources.length}>
          <ul class="notify-list">
            <For each={p().sources}>{(s) => <li>
              <Icon name="bellOff" size={16} />
              <span class="grow">
                <span class="name">{s.name}</span>
                {/* Older apps muted one kind of news only, or sent it to the summary. */}
                <Show when={s.kind != null || s.level !== "silent"}><span class="sub">{[s.kind != null && kind()?.(s.kind), s.level !== "silent" && "Only in the summary"].filter(Boolean).join(" · ")}</span></Show>
              </span>
              <button type="button" class="btn" aria-label={`Unmute ${s.name}`} disabled={unmuting()} onClick={() => void unmute(s.key, s.kind)}>Unmute</button>
            </li>}</For>
          </ul>
        </Show>
      </Row>
    </>}</Show>
  </Card>;
}
