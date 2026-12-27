// Settings → Devices → Activity: what agents did on your machines, newest first. Each machine's latest
// actions as the server saw them (any device can look); in the desktop app, also everything
// done on this computer as it recorded it itself. Devices links here instead of listing it.
import { For, Show, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import { activityFocus, nodeStatus, outcomeInfo, setActivityFocus } from "../../lib/machineControls";
import { listMachines, onMachinesChanged, type MachineActivity, type MachineInfo } from "../../lib/machines";
import { isDesktopApp } from "../../lib/native";
import { RpcError } from "../../lib/transport";
import { errorMessage } from "../../lib/ui";
import { tildify } from "../../lib/util";
import { when } from "../../lib/when";
import { Icon, Spinner } from "../icons";
import { ActivityLog } from "./ThisComputerPanel";
import "../../styles/machines.css";
import "../../styles/ux-device.css";

/** An older server: no machines there. */
const oldServer = (e: unknown) => e instanceof RpcError && (e.code === "bad_request" || e.code === "not_found") && /unknown|variant|method/i.test(e.message);

type Row = { m: MachineInfo; a: MachineActivity };

const VERB: Record<string, string> = { run: "Ran", "run as administrator": "Ran as administrator", read: "Read", list: "Listed", write: "Wrote", edit: "Edited" };

export function ActivityTab() {
  const [machines, { refetch }] = createResource(async () => {
    try {
      return await listMachines();
    } catch (e) {
      if (oldServer(e)) return [] as MachineInfo[];
      throw e;
    }
  });
  onCleanup(onMachinesChanged(() => void refetch(), true));
  const [local] = createResource(async () => (isDesktopApp ? ((await nodeStatus().catch(() => null)) ?? null) : null));

  // Opened from a machine in Devices: that machine first.
  const [which, setWhich] = createSignal<string | null>(activityFocus());
  setActivityFocus(null);

  const selected = () => machines.latest?.find((m) => m.id === which());
  const rows = createMemo<Row[]>(() =>
    (machines.latest ?? [])
      .filter((m) => !selected() || m.id === selected()!.id)
      .flatMap((m) => m.recent.map((a) => ({ m, a })))
      .sort((x, y) => y.a.ts - x.a.ts),
  );

  return (
    <div class="stack act" id="reported-machine-activity" tabIndex={-1} role="region" aria-label="Activity reported to the server">
      <Show
        when={machines.latest}
        fallback={
          <div class="empty-state">
            <Show when={machines.error} fallback={<Spinner size={20} />}>
              <span class="empty-icon">
                <Icon name="alertCircle" size={20} />
              </span>
              <p>{errorMessage(machines.error)}</p>
            </Show>
          </div>
        }
      >
        <Show when={(machines.latest?.length ?? 0) > 1 || selected()}>
          <label class="act-filter">
            <span class="field-label">Computer</span>
            <select class="input" value={selected()?.id ?? ""} onChange={(e) => setWhich(e.currentTarget.value || null)}>
              <option value="">All computers</option>
              <For each={machines.latest}>{(m) => <option value={m.id}>{m.name}</option>}</For>
            </select>
          </label>
        </Show>
        <Show
          when={rows().length}
          fallback={<p class="muted small act-empty">{selected() ? `No recent actions reported for ${selected()!.name}.` : machines.latest?.length ? "No recent actions reported yet." : "This lists what agents do on your other computers. None is added yet."}</p>}
        >
          <ul class="act-list" aria-label="What agents did">
            <For each={rows()}>{(r) => <ActRow row={r} />}</For>
          </ul>
        </Show>
      </Show>
      <Show when={isDesktopApp && local()?.node}>
        <ActivityLog />
      </Show>
    </div>
  );
}

/** One action: what it did (two lines; a tap shows all of it), where, who, when, how it ended. */
function ActRow(props: { row: Row }) {
  const [open, setOpen] = createSignal(false);
  const a = () => props.row.a;
  const o = () => outcomeInfo(a().outcome);
  const target = () => a().action === "run" || a().action === "run as administrator" ? a().target : tildify(a().target, props.row.m.home);
  const meta = () => [props.row.m.name, a().bot ?? "", a().chat ? `in “${a().chat}”` : ""].filter(Boolean).join(" · ");
  return (
    <li>
      <button type="button" class="act-row" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <span class="act-what">
          <span class="act-line">
            <span class="act-verb">{VERB[a().action] ?? a().action}</span> <span class="mono act-target">{target()}</span>
          </span>
          <span class="act-meta">{meta()} · <time dateTime={new Date(a().ts).toISOString()}>{when(a().ts, open())}</time></span>
        </span>
        <span class={`act-outcome ${o().tone ? `badge badge-${o().tone}` : ""}`}>{o().label}</span>
        <Icon name="chevronDown" size={13} class="act-chev" />
      </button>
    </li>
  );
}
