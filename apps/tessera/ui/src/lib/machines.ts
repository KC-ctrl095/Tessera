// The server's list of machines, shared by chat tool cards and Settings.
import { createSignal } from "solid-js";
import type { MachineInfo } from "../proto/MachineInfo";
import { backend } from "./backend";
import { truncate, tryParseJson } from "./util";

export type { DeviceInfo } from "../proto/DeviceInfo";
export type { MachineActivity } from "../proto/MachineActivity";
export type { MachineAsk } from "../proto/MachineAsk";
export type { MachineScope } from "../proto/MachineScope";
export type { NodeLogEntry } from "../proto/NodeLogEntry";
export type { NodeStatus } from "../proto/NodeStatus";
export type { MachineInfo };

// (Through the backend directly: lib/store.ts forwards `machines_changed` here.)
export const listMachines = () => backend.call<MachineInfo[]>({ method: "list_machines" });

/** The last list seen, for naming machines in tool and approval cards. */
const [known, setKnown] = createSignal<MachineInfo[]>([]);
let loading: Promise<void> | null = null;
/** Something showed a machine: from then on the list is kept right, also when it didn't come the first time. */
let wanted = false;
/** Settings → Devices loaded the list: cards use it too. */
export function rememberMachines(list: MachineInfo[]) {
  setKnown(list);
  wanted = true;
  loading ??= Promise.resolve();
}
/** Load the list once (cards call this when they show a machine call). */
const load = () =>
  (loading = listMachines().then(
    (l) => void setKnown(l),
    () => void (loading = null),
  ));
export function ensureMachines() {
  wanted = true;
  if (!loading) load();
}

const changeListeners = new Map<() => void, boolean>();
/**
 * `machines_changed`: a machine came, went, was paused or changed what it allows. `activity`: also when an agent's
 * action only started or ended there, for what shows that.
 */
export function onMachinesChanged(cb: () => void, activity = false) {
  changeListeners.set(cb, activity);
  return () => changeListeners.delete(cb);
}
export function machinesChanged(activity = false) {
  // (The cards name machines: no action changes that, and the list with everything that ran is long.)
  if (wanted && !activity) load();
  for (const [cb, shows] of changeListeners) if (shows || !activity) cb();
}

/** Explicit backends win; old nodes fall back only to their own reported OS. */
export function machinePlatform(os = "", features?: string[] | null) {
  const windows = /^win/i.test(os);
  const mac = /^(mac|darwin)/i.test(os);
  const unix = /^(linux|mac|darwin|.*bsd|android|illumos|solaris)/i.test(os);
  const has = (name: string, legacy: boolean) => features == null ? legacy : features.includes(name);
  return { windows, mac, desktop: has("desktop", /^linux/i.test(os)) || has("desktop_session", false), admin: has("admin", unix), terminal: has("terminal", unix), sandbox: has("sandbox", unix && !mac), webviews: has("webviews", unix) };
}

// ── machine calls in chats ───────────────────────────────────────────────

/** The `machines` tool, or `desktop` (a machine's screen). */
export const isMachineTool = (name: string) => /^(machines?|desktop)$/i.test(name);

/** A machine by id, as last listed (loads the list once; reactive). */
export function knownMachine(id: string): MachineInfo | undefined {
  ensureMachines();
  return known().find((x) => x.id === id);
}

/** The machine a call names: its display name when known (by id or name), else what the agent wrote. */
export function machineName(ref: string): string {
  const m = known().find((x) => x.id === ref) ?? known().find((x) => x.name.toLowerCase() === ref.toLowerCase());
  return m?.name ?? ref;
}

/**
 * A `machines` call in plain words: `{ machine: "Desktop", text: "run cargo build in ~/proj" }`.
 * `machine` is null for calls about no single machine (listing them). `summary`: the server's
 * approval summary ("on Desktop: cargo build"), which names the machine when the arguments don't.
 */
export function machineCall(args: unknown, summary?: string, full = false): { machine: string | null; action: string; text: string } {
  const parsed = typeof args === "string" ? tryParseJson(args) : args;
  const o = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const ref = str(o.machine) || str(o.machine_id) || str(o.id) || str(o.name) || (/^on (.+?): /i.exec(summary ?? "")?.[1] ?? "");
  const action = str(o.action).toLowerCase() || (str(o.command) ? "run" : ref ? "" : "list");
  const path = str(o.path) || str(o.file_path) || str(o.dir);
  const cwd = str(o.cwd) || str(o.workdir) || str(o.dir);
  // Approvals show it all (what is approved is what runs); cards and lines show the first line.
  const firstLine = (s: string) => (!full && s.includes("\n") ? s.split("\n")[0] + " …" : s);
  let text: string;
  switch (action) {
    case "run":
    case "exec":
    case "bash":
    case "command":
      // As administrator (root, outside the sandbox): said first, so an approval can't read as an ordinary command.
      text = `${o.admin === true ? "run as administrator" : "run"} ${firstLine(str(o.command) || str(o.cmd))}${cwd ? ` in ${cwd}` : ""}`;
      break;
    case "read":
      text = `read ${path}`;
      break;
    case "write":
      text = `write ${path}`;
      break;
    case "edit":
      text = `edit ${path}`;
      break;
    case "ls":
    case "list_dir":
    case "list_files":
      text = `list ${path || "files"}`;
      break;
    case "list":
    case "status":
      text = ref ? `check ${machineName(ref)}` : "list your machines";
      break;
    // The `desktop` tool: a machine's screen, mouse and keyboard.
    case "screenshot":
      text = "look at the screen";
      break;
    case "screens":
      text = "list the screens";
      break;
    case "click": {
      const how = o.button === "right" ? "right-click" : o.button === "middle" ? "middle-click" : o.clicks === 2 ? "double-click" : "click";
      text = `${how} at ${o.x},${o.y}`;
      break;
    }
    case "move":
      text = `move the pointer to ${o.x},${o.y}`;
      break;
    case "drag":
      text = `drag from ${o.x},${o.y} to ${o.to_x},${o.to_y}`;
      break;
    case "scroll": {
      const dy = Number(o.dy) || 0;
      const dx = Number(o.dx) || 0;
      text = `scroll ${[dy ? `${dy > 0 ? "down" : "up"} ${Math.abs(dy)}` : "", dx ? `${dx > 0 ? "right" : "left"} ${Math.abs(dx)}` : ""].filter(Boolean).join(" and ")} at ${o.x},${o.y}`;
      break;
    }
    case "type": {
      // What gets typed is shown, as a command is: the user approves exactly that,
      // with Enter and Tab visible (they can send a message or run a command).
      const raw = typeof o.text === "string" ? o.text : "";
      text = `type “${raw.replace(/\r\n?|\n/g, "⏎").replace(/\t/g, "⇥")}”`;
      break;
    }
    case "key":
      text = `press ${str(o.keys)}`;
      break;
    default:
      text = [action, path || str(o.command)].filter(Boolean).join(" ");
  }
  // The desktop tool: which screen, and a screenshot after acting.
  if (typeof o.screen === "number" && o.screen > 1) text += ` on screen ${o.screen}`;
  if (o.look === true && action !== "screenshot") text += ", then look at the screen";
  // The agent may leave the machine out when there is only one.
  const only = !ref && action !== "list" && known().length === 1 ? known()[0].name : null;
  text = text.trim() || "use it";
  return { machine: ref ? machineName(ref) : only, action, text: full ? text : truncate(text, 160) };
}

/** "On Desktop: run cargo build in ~/proj" (or "List your machines"). */
export function machineCallLine(args: unknown, summary?: string, full = false): string {
  const c = machineCall(args, summary, full);
  return c.machine ? `On ${c.machine}: ${c.text}` : c.text.charAt(0).toUpperCase() + c.text.slice(1);
}
