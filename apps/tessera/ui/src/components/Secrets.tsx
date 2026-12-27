// Settings → Passwords & keys: logins (username, password, one-time
// codes…), API keys and custom sets of values the agents can use in
// commands without ever seeing them. Values are write-only: after saving
// they can be replaced, never shown (not even how long they are). Each one
// also says who can use it (any chat, or only some bots) and where (this
// server, some machines); the server enforces both whenever a command asks.
// On top: whether ones typed in a chat are saved at once, asked about, or
// kept for that chat only (`secret_saving`), and whether saved ones may be
// used on the user's machines (`secret_machines`: each password follows it
// unless it chooses for itself); those kept for a chat are listed apart,
// with Save. Titles that say little ("saved from a chat") get suggestions.
import { For, Show, createMemo, createResource, createSignal, createUniqueId, onMount, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import "../styles/credentials.css";
import "../styles/ux-safe.css";
import type { SecretInfo } from "../proto/SecretInfo";
import type { SecretKind } from "../proto/SecretKind";
import type { SecretTitle } from "../proto/SecretTitle";
import type { SecurityInfo } from "../proto/SecurityInfo";
import { listMachines, type MachineInfo } from "../lib/machines";
import { secretVars } from "../lib/marks";
import { readSecrets } from "../lib/saved";
import { api, call, state } from "../lib/store";
import { confirmDialog, errorMessage, setSettingsTab, toast, toastError } from "../lib/ui";
import { holdUnsaved, leaveForm } from "../lib/unsaved";
import { touchUi } from "../lib/util";
import { openSession } from "../lib/workspace";
import { whenIn } from "../lib/when";
import { sessionLabel } from "./bots";
import { Icon, Spinner } from "./icons";
import { Toggle, openMenu } from "./primitives";
import { AccessPicker, accessLabel } from "./settings/AccessPicker";
import { Card, Scope, SwitchRow, Unfold, pageWaitsFor } from "./settings/kit";
import { passwordsKeptOut } from "./settings/securityState";
import { SavingChoice } from "./settings/SecretSaving";
import { acceptTyped } from "./settings/securityState";
import { MachinesChoice } from "./settings/SecretMachines";
import { SecretInput } from "./SecretInput";

const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;
const FIELD_NAME = /^[a-z0-9_]{1,32}$/;
const BASE32 = /^[A-Z2-7]{16,}=*$/;

/** The fields a login offers up front, in order. */
const LOGIN_FIELDS: { key: string; label: string; secret?: boolean; placeholder?: string; type?: string }[] = [
  { key: "username", label: "Username" },
  { key: "email", label: "Email", type: "email" },
  { key: "password", label: "Password", secret: true },
  { key: "url", label: "Sign-in page", placeholder: "The address where you sign in", type: "url" },
  { key: "totp", label: "Two-factor setup key", secret: true, placeholder: "The key shown next to the QR code" },
];

const EDIT_TITLE: Record<SecretKind, string> = { token: "Edit key", login: "Edit login", custom: "Edit values" };

/** "GitHub" → GITHUB, "My bank (EU)" → MY_BANK_EU. */
export function envName(description: string): string {
  return description
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^(\d)/, "_$1")
    .slice(0, 48);
}

/** "This server", "Desktop", "This server and Desktop", "Nowhere yet". */
export function placesLabel(onServer: boolean, onMachines: string[], machines: MachineInfo[]): string {
  const names = onMachines.map((id) => machines.find((m) => m.id === id)?.name).filter((n): n is string => !!n);
  const all = [...(onServer ? ["This server"] : []), ...names];
  if (!all.length) return "Nowhere yet";
  return all.length <= 2 ? all.join(" and ") : `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`;
}

/** The machines a password may be used on: its own, or what the setting for all of them allows ("all" for every machine). */
export function machinesOf(onMachines: string[], follows: boolean | undefined, security: SecurityInfo | null | undefined): string[] | "all" {
  // Older servers have no setting: a password's own list is all there is.
  if (!follows || security?.secret_machines === undefined) return onMachines;
  if (security.secret_machines === "all") return "all";
  return security.secret_machines === "picked" ? security.secret_machines_picked ?? [] : [];
}

/** The machines (ids, of those listed) whose commands may use a saved one now. */
export function reachableMachines(s: Pick<SecretInfo, "on_machines" | "machines_default">, security: SecurityInfo | null | undefined, machines: MachineInfo[]): string[] {
  const ids = machinesOf(s.on_machines ?? [], s.machines_default, security);
  return ids === "all" ? machines.map((m) => m.id) : ids.filter((id) => machines.some((m) => m.id === id));
}

/** A list row's "where": "This server", "This server and Desktop", "This server and all your machines". */
export function whereLabel(s: Pick<SecretInfo, "on_server" | "on_machines" | "machines_default">, security: SecurityInfo | null | undefined, machines: MachineInfo[]): string {
  const onServer = s.on_server ?? true;
  const ids = machinesOf(s.on_machines ?? [], s.machines_default, security);
  if (ids === "all") return `${onServer ? "This server and all your machines" : "All your machines"} (including future ones)`;
  return placesLabel(onServer, ids, machines);
}


const firstUseLabel = (ask: boolean) => (ask ? "each chat asks before it first uses it" : "without asking first");

interface Draft {
  kind: SecretKind;
  description: string;
  name: string;
  /** The user typed the name themselves (stop deriving it). */
  nameTouched: boolean;
  /** New values typed (never the stored ones, which are never sent here). */
  values: Record<string, string>;
  /** Stored fields being replaced (an input is open for them). */
  replacing: string[];
  /** Extra fields beyond the standard login ones, in order. */
  extra: string[];
  remove: string[];
  ask: boolean;
  hosts: string;
  /** Who can use it: null = any chat; ids = only these bots. */
  bots: string[] | null;
  onServer: boolean;
  onMachines: string[];
  /** Its machines follow the setting for all passwords (`machines_default`). */
  machinesDefault: boolean;
  /** The user changed which machines (only then are they sent: an unloaded machine list never clears them). */
  machinesTouched: boolean;
}

const blank = (kind: SecretKind): Draft => ({
  kind,
  description: "",
  name: "",
  nameTouched: false,
  values: {},
  replacing: [],
  extra: [],
  remove: [],
  ask: true,
  hosts: "",
  bots: null,
  onServer: true,
  onMachines: [],
  // New ones start on this server only (as the server saves them too).
  machinesDefault: false,
  machinesTouched: false,
});

/** Add one, or edit one (`existing`: its values are never loaded, only replaced). */
function SecretEditor(props: {
  existing?: SecretInfo;
  kind: SecretKind;
  taken: string[];
  machines: MachineInfo[];
  security?: SecurityInfo | null;
  /** Told once how to ask whether something in it isn't saved. */
  held: (dirty: () => boolean) => void;
  onDone: (saved: boolean) => void;
  onDelete?: () => void;
}) {
  const ex = props.existing;
  const [d, setD] = createStore<Draft>(
    ex
      ? {
          kind: ex.kind,
          description: ex.description,
          name: ex.name,
          nameTouched: true,
          values: {},
          replacing: [],
          extra: ex.kind === "token" ? [] : ex.fields.filter((f) => ex.kind === "custom" || !LOGIN_FIELDS.some((l) => l.key === f)),
          remove: [],
          ask: ex.ask,
          hosts: ex.hosts.join(", "),
          bots: ex.bots ?? null,
          onServer: ex.on_server ?? true,
          onMachines: [...(ex.on_machines ?? [])],
          // Older servers send nothing: its own list is all there is.
          machinesDefault: ex.machines_default ?? false,
          machinesTouched: false,
        }
      : blank(props.kind),
  );
  const [newField, setNewField] = createSignal("");
  /** The new-field input is out: a set of values starts with it, a login offers it behind a link. */
  const [addOpen, setAddOpen] = createSignal(!ex && props.kind === "custom");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const before = JSON.stringify(d);
  const dirty = () => JSON.stringify(d) !== before || !!newField().trim();
  holdUnsaved(dirty);
  props.held(dirty);
  /** A value is stored for this field (and isn't being removed). */
  const stored = (f: string) => !!ex && (ex.kind === "token" ? f === "value" : ex.fields.includes(f)) && !d.remove.includes(f);
  const renamed = () => !!ex && d.name !== ex.name;

  const nameError = () => {
    if (!d.name) return null;
    if (!SECRET_NAME.test(d.name)) return "Capital letters, digits and _ only, not starting with a digit.";
    if ((!ex || renamed()) && props.taken.includes(d.name)) return `${d.name} is taken. Pick another name.`;
    return null;
  };
  const totpError = () => {
    const v = (d.values.totp ?? "").replace(/\s+/g, "").toUpperCase();
    return v && !BASE32.test(v) ? "That doesn't look like a two-factor setup key: it's the text shown next to the QR code when you set up two-factor login." : null;
  };
  /** Fields it will have after saving (for the variables preview). */
  const fieldsAfter = createMemo(() => {
    if (d.kind === "token") return [];
    const keys = new Set<string>();
    for (const f of ex?.fields ?? []) if (!d.remove.includes(f)) keys.add(f);
    for (const [k, v] of Object.entries(d.values)) if (v) keys.add(k);
    const order = [...LOGIN_FIELDS.map((l) => l.key), ...d.extra];
    return [...keys].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  });
  const vars = () => (d.name && !nameError() ? secretVars(d.name, d.kind, fieldsAfter()) : []);
  const oldVars = () => (ex ? secretVars(ex.name, ex.kind, ex.fields.filter((f) => !d.remove.includes(f))) : []);

  /** The server has the setting for all passwords, so a password can follow it. */
  const hasDefault = () => props.security?.secret_machines !== undefined;
  const following = () => hasDefault() && d.machinesDefault;
  const machinesAfter = () => {
    const ids = machinesOf(d.onMachines, following(), props.security);
    return ids === "all" ? props.machines.map((m) => m.id) : ids.filter((id) => props.machines.some((m) => m.id === id));
  };
  const nowhere = () => !d.onServer && !(following() && props.security?.secret_machines === "all") && !machinesAfter().length;
  let details!: HTMLDetailsElement;
  let form!: HTMLFormElement;
  // All of it in view, whatever stood at the foot of the page; the first box is ready to type in (a finger chooses one itself).
  onMount(() => requestAnimationFrame(() => {
    form.closest("li, .card")?.scrollIntoView({ block: "start" });
    if (!touchUi()) form.querySelector("input")?.focus({ preventScroll: true });
  }));
  /** Where "Like my other passwords" puts it now. */
  const followText = () => {
    const sec = props.security;
    if (sec?.secret_machines === "all") return "On all your machines, including ones you add later, as set at the top of this page.";
    const names = machinesAfter()
      .map((id) => props.machines.find((m) => m.id === id)?.name)
      .filter((n): n is string => !!n);
    return names.length ? `On ${names.join(", ")}, as set at the top of this page.` : "On none of your machines, as set at the top of this page.";
  };

  const setDescription = (v: string) => {
    setD("description", v);
    if (!d.nameTouched && !ex) setD("name", envName(v) + (d.kind === "token" && envName(v) && !/_(TOKEN|KEY|SECRET)$/.test(envName(v)) ? "_TOKEN" : ""));
  };
  const addField = () => {
    const f = newField().trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!FIELD_NAME.test(f)) return setError("Field names are lowercase letters, digits and _ (like api_key).");
    if (d.extra.includes(f) || (d.kind === "login" && LOGIN_FIELDS.some((l) => l.key === f))) return setError(`There is already a ${f} field.`);
    setError(null);
    setD("extra", (l) => [...l, f]);
    setNewField("");
  };
  const toggleMachine = (id: string) => {
    setD("onMachines", (l) => (l.includes(id) ? l.filter((x) => x !== id) : [...l, id]));
    setD("machinesTouched", true);
  };
  const setFollowing = (v: boolean) => {
    setD("machinesDefault", v);
    setD("machinesTouched", true);
  };

  const save = async (e: Event) => {
    e.preventDefault();
    setError(null);
    if (!d.name) return setError("Give it a name (it becomes the variable name).");
    if (nameError()) { details.open = true; return setError(nameError()); }
    if (totpError()) { details.open = true; return setError(totpError()); }
    const fields: Record<string, string> = {};
    // Only what was typed: a blank field keeps the saved value.
    for (const [k, v] of Object.entries(d.values)) if (v) fields[k] = k === "totp" ? v.replace(/\s+/g, "").toUpperCase() : v;
    if (d.kind === "token") {
      if (!fields.value && !ex) return setError("Paste the key's value.");
    } else if (!fieldsAfter().length) return setError("Fill in at least one value.");
    if (busy()) return;
    setBusy(true);
    try {
      if (d.bots?.length && d.ask && (!ex || ex.bots == null || d.bots.some((id) => !ex.bots?.includes(id))) &&
        !(await confirmDialog({
          title: "Let these bots use it without asking first?",
          body: "The bots you pick can use it in their chats, scheduled duties and helpers without a password-specific command approval. Their commands receive the value and can send it anywhere. Other safety rules still apply.",
          confirmLabel: "Save bot access",
        }))) return;
      const saved = await api.saveSecret({
        name: ex?.name ?? d.name,
        kind: d.kind,
        description: d.description.trim(),
        fields,
        remove_fields: d.remove,
        ask: d.ask,
        hosts: d.hosts
          .split(/[\s,]+/)
          .map((h) => h.trim())
          .filter(Boolean),
        bots: d.bots,
        on_server: d.onServer,
        // Only what the user changed: a machine list that didn't load never clears them.
        ...(d.machinesTouched
          ? {
              on_machines: d.onMachines.filter((id) => props.machines.some((m) => m.id === id)),
              ...(hasDefault() ? { machines_default: d.machinesDefault } : {}),
            }
          : {}),
        ...(renamed() ? { new_name: d.name } : {}),
      });
      toast({ level: "success", message: !ex ? "Saved. It can't be shown again" : renamed() ? `Saved, now ${saved.name}` : "Saved", timeout: 2600 });
      props.onDone(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  /** One value: an input when new or being replaced, else "Saved" with Replace…. */
  const ValueBox = (p: { k: string; label: string; secret?: boolean; placeholder?: string; type?: string; first?: boolean }) => (
    <Show
      when={!stored(p.k) || d.replacing.includes(p.k)}
      fallback={
        <div class="cred-saved">
          <span class="cred-saved-note">Saved, can't be shown again</span>
          <button type="button" class="btn cred-replace" onClick={() => setD("replacing", (l) => [...l, p.k])}>
            Replace…
          </button>
        </div>
      }
    >
      <SecretInput
        value={d.values[p.k] ?? ""}
        onInput={(v) => setD("values", p.k, v)}
        secret={p.secret}
        type={p.type}
        label={stored(p.k) ? `New ${p.label.toLowerCase()}` : p.label}
        placeholder={stored(p.k) ? `New ${p.label.toLowerCase()} (empty keeps the saved one)` : p.placeholder}
        strength={p.k === "password"}
        mono={p.k === "totp"}
        autofocus={stored(p.k)}
      />
      <Show when={stored(p.k)}>
        <button
          type="button"
          class="link-btn small-link cred-keep"
          onClick={() => {
            setD("replacing", (l) => l.filter((x) => x !== p.k));
            setD("values", p.k, undefined!);
          }}
        >
          Keep the saved one
        </button>
      </Show>
    </Show>
  );

  const FieldRow = (p: { k: string; label: string; secret?: boolean; placeholder?: string; type?: string; removable?: boolean }) => (
    <div class="field sfield" classList={{ removed: d.remove.includes(p.k) }} data-field={p.k}>
      <span class="field-label">
        {p.label}
        <span class="spacer" />
        <Show when={stored(p.k) || d.remove.includes(p.k) || p.removable}>
          <button
            type="button"
            class="link-btn small-link"
            onClick={() => {
              if (d.remove.includes(p.k)) setD("remove", (l) => l.filter((x) => x !== p.k));
              else if (ex?.fields.includes(p.k)) setD("remove", (l) => [...l, p.k]);
              else {
                setD("extra", (l) => l.filter((x) => x !== p.k));
                setD("values", p.k, undefined!);
              }
            }}
          >
            {d.remove.includes(p.k) ? "Keep" : "Remove"}
          </button>
        </Show>
      </span>
      <Show when={!d.remove.includes(p.k)} fallback={<span class="field-help">Will be removed when you save.</span>}>
        <ValueBox k={p.k} label={p.label} secret={p.secret} placeholder={p.placeholder} type={p.type} />
        <Show when={p.k === "totp" && totpError()}>
          <span class="field-help danger-text">{totpError()}</span>
        </Show>
      </Show>
    </div>
  );

  /** One chip per machine: this password may be used there. */
  const MachineChips = () => (
    <For each={props.machines}>
      {(m) => (
        <button type="button" class="chip cred-place" aria-pressed={d.onMachines.includes(m.id)} onClick={() => toggleMachine(m.id)}>
          <Icon name="laptop" size={14} />
          <span>{m.name}</span>
          <Show when={!m.online}>
            <span class="cred-off">offline</span>
          </Show>
          <Show when={d.onMachines.includes(m.id)}>
            <Icon name="check" size={13} />
          </Show>
        </button>
      )}
    </For>
  );

  const NameField = () => (
    <label class="field">
      <span class="field-label">Name agents use</span>
      <input
        class="input mono"
        classList={{ invalid: !!nameError() }}
        value={d.name}
        placeholder="Made from the title"
        aria-label="Name"
        autocomplete="off"
        spellcheck={false}
        onInput={(e) => {
          setD("nameTouched", true);
          setD("name", e.currentTarget.value.toUpperCase().replace(/[\s-]+/g, "_"));
        }}
      />
      <span class="field-help" classList={{ "danger-text": !!nameError() }}>
        {nameError() ?? "What agents type to use it. They never see the value."}
      </span>
    </label>
  );
  const LoginFields = (p: { optional?: boolean }) => (
    <For each={LOGIN_FIELDS.filter((f) => !!p.optional !== ["username", "password"].includes(f.key))}>
      {(f) => <FieldRow k={f.key} label={f.label} secret={f.secret} placeholder={f.placeholder} type={f.type} />}
    </For>
  );
  const ExtraFields = () => (
    <div class="sfields">
      <For each={d.extra}>{(f) => <FieldRow k={f} label={f} secret removable />}</For>
      <Show
        when={addOpen()}
        fallback={
          <button type="button" class="link-btn small-link cred-more" onClick={() => setAddOpen(true)}>
            <Icon name="plus" size={13} /> Add a field
          </button>
        }
      >
        <div class="add-field">
          <input
            class="input mono"
            value={newField()}
            placeholder="field_name"
            aria-label="New field name"
            autocomplete="off"
            spellcheck={false}
            autofocus={d.kind !== "custom" || !!ex}
            onInput={(e) => setNewField(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addField();
              }
            }}
          />
          <button type="button" class="btn btn-sm" onClick={addField}>
            <Icon name="plus" size={14} /> Add field
          </button>
        </div>
      </Show>
    </div>
  );

  return (
    <form ref={form} class="secret-editor stack" onSubmit={save} autocomplete="off" onInvalid={(e) => {
      if (details.contains(e.target)) details.open = true;
    }}>
      <div class="grid2" classList={{ "safe-secret-title": !ex }}>
        <label class="field">
          <span class="field-label">Title</span>
          <input
            class="input"
            value={d.description}
            placeholder="What it is for"
            autocomplete="off"
            spellcheck={false}
            onInput={(e) => setDescription(e.currentTarget.value)}
          />
        </label>
        <Show when={ex}><NameField /></Show>
      </div>
      <Show when={renamed() && !nameError() && d.name}>
        <div class="form-error warn cred-rename">
          <Icon name="alert" size={14} />
          <span>
            {oldVars().map((v) => "$" + v).join(", ")} becomes {vars().map((v) => "$" + v).join(", ")}. Saved commands, skills, scheduled tasks and notes with the old name stop getting it.
          </span>
        </div>
      </Show>

      <Show
        when={d.kind !== "token"}
        fallback={
          <div class="field sfield" data-field="value">
            <span class="field-label">Value</span>
            <ValueBox k="value" label="Value" secret placeholder="Paste the key" />
          </div>
        }
      >
        <div class="sfields">
          <Show when={d.kind === "login"}>
            <Show when={ex} fallback={<LoginFields />}>
              <For each={LOGIN_FIELDS}>{(f) => <FieldRow k={f.key} label={f.label} secret={f.secret} placeholder={f.placeholder} type={f.type} />}</For>
            </Show>
          </Show>
          <Show when={ex || d.kind === "custom"}><ExtraFields /></Show>
        </div>
      </Show>

      <div class="cred-sec">
        <AccessPicker
          value={d.bots}
          onChange={(v) => setD("bots", v)}
          anyHelp="A bot can still be limited in its own settings."
          onlyHelp="In their chats, scheduled tasks and helpers, without asking first."
        />
        <Show when={d.bots === null}>
          <div class="setting-row cred-ask">
            <div class="setting-text">
              <div class="setting-title">Ask me before a chat first uses it</div>
              <div class="setting-help">{d.ask ? "Once in each chat. A chat on YOLO doesn't ask." : "No chat asks before a command uses it."}</div>
            </div>
            <Toggle checked={d.ask} onChange={(v) => setD("ask", v)} label="Ask before first use" />
          </div>
          <Show when={!d.ask}>
            <div class="form-error warn">
              <Icon name="alert" size={14} />
              <span>A command can send it anywhere. Turn this off only for what may leak.</span>
            </div>
          </Show>
        </Show>
      </div>

      <Show when={nowhere()}><p class="field-help warn-text" role="status">No chat can use it unless you allow it somewhere.</p></Show>
      <details ref={details} class="safe-secret-details" open={!!ex}>
        <summary>Fields, computers and sites<Unfold /></summary>
        <div class="stack">
          <Show when={!ex}>
            <NameField />
            <Show when={d.kind === "login"}>
              <div class="sfields"><LoginFields optional /><ExtraFields /></div>
            </Show>
          </Show>
          <Show when={vars().length}>
            <div class="var-preview">
              <span class="var-preview-label">The agent uses</span>
              <span class="var-chips">
                <For each={vars()}>{(v) => <code class="var-chip">${v}</code>}</For>
              </span>
            </div>
          </Show>

          <div class="cred-sec field cred-where-sec">
            <span class="field-label">Where it can be used</span>
            <div class="cred-places" role="group" aria-label="Where it can be used">
              <button type="button" class="chip cred-place" aria-pressed={d.onServer} onClick={() => setD("onServer", !d.onServer)}>
                <Icon name="server" size={14} />
                <span>This server</span>
                <Show when={d.onServer}>
                  <Icon name="check" size={13} />
                </Show>
              </button>
              <Show when={!hasDefault()}>
                <MachineChips />
              </Show>
            </div>
            <Show when={hasDefault() && props.machines.length > 0}>
              <div class="cred-machines-mode">
                <span class="cred-machines-label">On your machines</span>
                <div class="segmented cred-where-mode" role="radiogroup" aria-label="On my machines">
                  <button type="button" role="radio" aria-checked={d.machinesDefault} classList={{ active: d.machinesDefault }} onClick={() => setFollowing(true)}>
                    <span>Like my other passwords</span>
                  </button>
                  <button type="button" role="radio" aria-checked={!d.machinesDefault} classList={{ active: !d.machinesDefault }} onClick={() => setFollowing(false)}>
                    <span>Choose for this one</span>
                  </button>
                </div>
                <Show
                  when={!d.machinesDefault}
                  fallback={
                    <span class="field-help cred-follow">
                      <Icon name="laptop" size={13} /> {followText()}
                    </span>
                  }
                >
                  <div class="cred-places" role="group" aria-label="Machines that may use it">
                    <MachineChips />
                  </div>
                </Show>
              </div>
            </Show>
          </div>

          <label class="field">
            <span class="field-label">
              Sites for browser sign-in <span class="opt">optional</span>
            </span>
            <input class="input mono" value={d.hosts} placeholder="Any site" autocomplete="off" spellcheck={false} onInput={(e) => setD("hosts", e.currentTarget.value)} />
            <span class="field-help">Separated by commas. The browser fills it in only there. Commands can still send it anywhere.</span>
          </label>
        </div>
      </details>

      <Show when={error()}>
        <div class="form-error">{error()}</div>
      </Show>
      <div class="form-actions">
        <Show when={ex && props.onDelete}>
          <button type="button" class="btn btn-danger cred-delete" onClick={() => props.onDelete!()}>
            <Icon name="trash" size={14} /> Delete
          </button>
          <span class="spacer" />
        </Show>
        <button type="button" class="btn btn-ghost" onClick={() => leaveForm(() => props.onDone(false), dirty)}>
          Cancel
        </button>
        <button type="submit" class="btn btn-primary" disabled={busy()}>
          <Show when={busy()} fallback={<Icon name="lock" size={14} />}>
            <Spinner size={14} />
          </Show>
          {ex ? "Save changes" : "Save"}
        </button>
      </div>
    </form>
  );
}

// ── how credentials typed in a chat are saved ─────────────────────────────

type SecurityPatch = Partial<Pick<SecurityInfo, "save_secrets_from_chat" | "redact_patterns" | "secret_saving" | "secret_machines" | "secret_machines_picked">>;

/**
 * Top of the page: whether passwords and keys are taken out of chats, both what is typed and what
 * commands print, and what happens to those that were typed. Turning it off asks first.
 */
function SavingCard(props: { info: SecurityInfo; busy: boolean; onSet: (patch: SecurityPatch) => void }) {
  const typed = () => props.info.save_secrets_from_chat;
  /** Older versions had a switch for each half. */
  const half = () => typed() !== props.info.redact_patterns;
  const setOut = async (on: boolean) => {
    if (
      !on &&
      !(await confirmDialog({
        title: "Leave passwords in the chat?",
        body: "Passwords and keys you type, and those that commands print, would stay in the conversation and be sent to the AI.",
        confirmLabel: "Leave them in the chat",
        danger: true,
      }))
    )
      return;
    props.onSet({ save_secrets_from_chat: on, redact_patterns: on });
  };
  return (
    <div class="card cred-saving" data-saving={props.info.secret_saving ?? "off"}>
      <SwitchRow id="keep-out" title="Keep passwords and keys out of chats" checked={passwordsKeptOut(props.info)} disabled={props.busy} onChange={(v) => void setOut(v)}
        help={<span classList={{ "warn-text": !passwordsKeptOut(props.info) }}>
          {!half() ? (typed() ? "What looks like one is taken out before the AI reads it." : "What you type and what commands print reaches the AI.")
            : typed() ? "On for what you type, off for what commands print." : "On for what commands print, off for what you type."}
        </span>}
        details={<p>That is what you call a password, PIN or code, and keys in a known format. One without such a word stays as typed. To hand it over safely, add it here or use the chat's own field for passwords.</p>} />
      <Show when={props.info.secret_saving && typed()}>
        <SavingChoice value={props.info.secret_saving!} busy={props.busy} onChange={(x) => props.onSet({ secret_saving: x })} />
      </Show>
    </div>
  );
}

/** "Let saved passwords be used on my machines". Only on servers with the setting, once there is a machine. */
function MachinesCard(props: { info: SecurityInfo; machines: MachineInfo[]; busy: boolean; onSet: (patch: SecurityPatch) => void; children: JSX.Element }) {
  return (
    <Show when={props.info.secret_machines !== undefined && props.machines.length > 0}>
      <div class="card cred-machines" data-mode={props.info.secret_machines}>
        <MachinesChoice
          value={props.info.secret_machines ?? "off"}
          picked={props.info.secret_machines_picked ?? []}
          machines={props.machines}
          busy={props.busy}
          onChange={(secret_machines, picked) => props.onSet({ secret_machines, ...(picked ? { secret_machines_picked: picked } : {}) })}
        />
        {props.children}
      </div>
    </Show>
  );
}

/** Saved ones whose titles say little ("saved from a chat"): clearer ones to apply, each editable. */
function TitlesCard(props: { list: SecretTitle[]; onDone: () => void }) {
  const [open, setOpen] = createSignal(false);
  const [titles, setTitles] = createStore<Record<string, string>>({});
  const [skip, setSkip] = createStore<Record<string, boolean>>({});
  const [busy, setBusy] = createSignal(false);
  const chosen = () => props.list.filter((t) => !skip[t.name] && (titles[t.name] ?? t.suggested).trim());
  const apply = async () => {
    setBusy(true);
    let failed = 0;
    for (const t of chosen()) {
      try {
        await call<SecretInfo>({ method: "set_secret_title", params: { name: t.name, title: (titles[t.name] ?? t.suggested).trim() } });
      } catch {
        failed++;
      }
    }
    setBusy(false);
    setOpen(false);
    if (failed) toast({ level: "error", message: `${failed} couldn't be renamed` });
    else toast({ level: "success", message: "Titles updated", timeout: 2000 });
    props.onDone();
  };
  return (
    <Show when={props.list.length}>
      <div class="card cred-titles" classList={{ open: open() }}>
        <div class="cred-titles-head">
          <span class="grow">
            {props.list.length === 1 ? "1 title doesn't say what it's for" : `${props.list.length} titles don't say what they're for`}
          </span>
          <Show when={!open()}>
            <button type="button" class="btn cred-titles-open" onClick={() => setOpen(true)}>
              Suggest titles
            </button>
          </Show>
        </div>
        <Show when={open()}>
          <ul class="cred-titles-list">
            <For each={props.list}>
              {(t) => (
                <li class="cred-title-row" data-name={t.name}>
                  <input type="checkbox" checked={!skip[t.name]} aria-label={`Rename ${t.name}`} onChange={(e) => setSkip(t.name, !e.currentTarget.checked)} />
                  <div class="cred-title-fields">
                    <input class="input" value={titles[t.name] ?? t.suggested} aria-label={`New title for ${t.name}`} disabled={!!skip[t.name]} onInput={(e) => setTitles(t.name, e.currentTarget.value)} />
                    <span class="cred-title-was">
                      <code class="var-chip">${t.name}</code> {t.title ? `was “${t.title}”` : "had no title"}
                    </span>
                  </div>
                </li>
              )}
            </For>
          </ul>
          <div class="form-actions">
            <button type="button" class="btn btn-ghost" onClick={() => setOpen(false)}>
              Not now
            </button>
            <button type="button" class="btn btn-primary cred-titles-apply" disabled={busy() || !chosen().length} onClick={() => void apply()}>
              <Show when={busy()}>
                <Spinner size={14} />
              </Show>
              Rename {chosen().length}
            </button>
          </div>
        </Show>
      </div>
    </Show>
  );
}

// ── the list ─────────────────────────────────────────────────────────────

type Group = "login" | "key" | "twofactor";
const GROUPS: { id: Group; label: string }[] = [
  { id: "login", label: "Logins" },
  { id: "key", label: "Keys & tokens" },
  { id: "twofactor", label: "Two-factor" },
];

/** Two-factor: a one-time code, or a login that holds only a code seed (and whose it is). */
export function groupOf(s: SecretInfo): Group {
  if (s.kind === "token") return /^ONE_TIME_CODE(_\d+)?$/.test(s.name) ? "twofactor" : "key";
  if (s.kind === "login") return s.fields.includes("totp") && s.fields.every((f) => ["totp", "username", "email", "url"].includes(f)) ? "twofactor" : "login";
  return "key";
}

/** Matches a search: its description, name, variables or sites. */
function matches(s: SecretInfo, q: string): boolean {
  if (!q) return true;
  const hay = [s.description, s.name, ...secretVars(s.name, s.kind, s.fields), ...s.hosts].join(" ").toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w.replace(/^\$/, "")));
}

/** A search box shows once the list is longer than this. */
const SEARCH_FROM = 6;

const chatLabel = (id: string) => {
  const info = state.sessions[id]?.info;
  return info ? sessionLabel(info) : "a chat";
};

export function SecretsTab() {
  const [secrets, { refetch }] = createResource(() => readSecrets());
  // Older servers, or no machines: just this server.
  const [machines] = createResource(() => listMachines().catch(() => [] as MachineInfo[]), { initialValue: [] });
  const [security, { mutate: setSecurity }] = createResource(() => call<SecurityInfo>({ method: "get_security" }).catch(() => null));
  // Clearer titles for the ones that say little (older servers: none), again whenever the list changes.
  const [titles, { refetch: refetchTitles }] = createResource(secrets, () => call<SecretTitle[]>({ method: "suggest_secret_titles" }).catch(() => [] as SecretTitle[]));
  pageWaitsFor(() => (!secrets.error && !titles.latest) || machines.loading || security.loading);
  const [securityBusy, setSecurityBusy] = createSignal(false);
  const setSecurityPatch = async (patch: SecurityPatch) => {
    if (securityBusy()) return;
    setSecurityBusy(true);
    try {
      setSecurity(acceptTyped(await call<SecurityInfo>({ method: "set_security", params: patch })));
    } catch (e) {
      toastError(e, "Couldn't save");
    } finally {
      setSecurityBusy(false);
    }
  };
  /** null = list; "new:<kind>" = adding; a name = editing that one. */
  const [editing, setEditing] = createSignal<string | null>(null);
  let typed = () => false;
  /** To another one: what is half-written in the one before isn't dropped without asking. */
  const edit = (which: string) => leaveForm(() => { typed = () => false; setEditing(which); }, typed);
  const [query, setQuery] = createSignal("");
  const all = createMemo(() => [...(secrets() ?? [])].sort((a, b) => (a.description || a.name).localeCompare(b.description || b.name)));
  const kept = createMemo(() => all().filter((s) => s.chat));
  const saved = createMemo(() => all().filter((s) => !s.chat));
  // Only while the search box shows (a list that got short again shows all).
  const shown = createMemo(() => saved().filter((s) => matches(s, saved().length > SEARCH_FROM ? query().trim() : "")));
  const adding = () => editing()?.startsWith("new:") ?? false;
  const reach = (s: SecretInfo) => (s.chat ? [] : reachableMachines(s, security(), machines() ?? []));
  /** Saved ones other computers can use, and those computers' names. */
  const roaming = createMemo(() => saved().filter((s) => reach(s).length > 0));
  const roamingOn = createMemo(() => {
    const ids = new Set(roaming().flatMap(reach));
    return (machines() ?? []).filter((m) => ids.has(m.id)).map((m) => m.name);
  });
  const [narrowing, setNarrowing] = createSignal(false);
  /** Every saved one back to this server only, and the setting for all of them off. */
  const keepHere = async () => {
    // One kept off this server (only for a machine) stays as it is: moving it here would widen it.
    const list = roaming().filter((s) => s.on_server !== false);
    const skipped = roaming().length - list.length;
    if (!list.length) return;
    const ok = await confirmDialog({
      title: list.length === 1 ? "Keep it on this server only?" : `Keep ${list.length} on this server only?`,
      body:
        `Commands on ${roamingOn().join(", ")} won't get them any more. You can still allow a machine for one password when you edit it.` +
        (skipped ? ` ${skipped === 1 ? "One that is only for a machine stays" : `${skipped} that are only for a machine stay`} as set.` : ""),
      confirmLabel: "Keep on this server",
    });
    if (!ok) return;
    setNarrowing(true);
    let failed = 0;
    for (const s of list) {
      try {
        await api.saveSecret({ name: s.name, kind: s.kind, description: s.description, fields: {}, ask: s.ask, hosts: s.hosts, on_machines: [], machines_default: false });
      } catch {
        failed++;
      }
    }
    if (security()?.secret_machines !== undefined && security()?.secret_machines !== "off") await setSecurityPatch({ secret_machines: "off" });
    setNarrowing(false);
    void refetch();
    if (failed) toast({ level: "error", message: `${failed} couldn't be changed` });
    else toast({ level: "success", message: "Kept on this server only", timeout: 2200 });
  };
  const done = (ok: boolean) => {
    typed = () => false;
    setEditing(null);
    if (ok) void refetch();
  };
  const remove = async (s: SecretInfo) => {
    const ok = await confirmDialog({
      title: `Delete “${s.description || s.name}”?`,
      body: s.chat ? `Only “${chatLabel(s.chat)}” has it. Commands there that use it stop working, and it can't be undone.` : "Agents that use it stop getting it, and it can't be undone.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    try {
      if (s.chat) await api.decideChatSecret(s.chat, s.name, "forget");
      else await api.deleteSecret(s.name);
      if (editing() === s.name) done(false);
      void refetch();
    } catch (e) {
      toastError(e);
    }
  };
  const keep = async (s: SecretInfo) => {
    try {
      await api.decideChatSecret(s.chat!, s.name, "save");
      toast({ level: "success", message: `${s.description || s.name} saved. Any chat can use it now`, timeout: 2600 });
      void refetch();
    } catch (e) {
      toastError(e, "Couldn't save it");
    }
  };
  const addMenu = (anchor: HTMLElement) =>
    openMenu(
      anchor,
      [
        { label: "Login", icon: "user", description: "Username, password, codes", onSelect: () => edit("new:login") },
        { label: "Key or token", icon: "key", description: "One value, like an API key", onSelect: () => edit("new:token") },
        { label: "Several values", icon: "variable", description: "Your own set of named fields", onSelect: () => edit("new:custom") },
      ],
      "bottom-end",
      { sheet: false, class: "cred-add-menu" },
    );
  const editor = (s?: SecretInfo) => (
    <SecretEditor
      existing={s}
      kind={(s?.kind ?? editing()!.slice(4) ?? "token") as SecretKind}
      taken={(secrets() ?? []).map((x) => x.name)}
      machines={machines() ?? []}
      security={security()}
      held={(dirty) => (typed = dirty)}
      onDone={done}
      onDelete={s ? () => void remove(s) : undefined}
    />
  );

  /** A saved one: what it is for, in full, and one grey line. Pressing it shows the names commands know it by, who can use it and where. */
  const Saved = (p: { s: SecretInfo; line: JSX.Element; facts: JSX.Element; actions: JSX.Element; class?: string }) => {
    const [open, setOpen] = createSignal(false);
    const id = createUniqueId();
    return (
      <li class="secret-item" classList={{ [p.class ?? ""]: !!p.class }} data-name={p.s.name}>
        <button type="button" class="secret-open" aria-expanded={open()} aria-controls={id} onClick={() => setOpen(!open())}>
          <span class="secret-title">{p.s.description || p.s.name}<Unfold /></span>
          <span class="secret-meta">{p.line}</span>
        </button>
        <div class="secret-actions">{p.actions}</div>
        <dl class="secret-facts" id={id} hidden={!open()}>
          <Show when={open()}>
            {p.facts}
            <dt>In commands</dt>
            <dd class="var-chips"><For each={secretVars(p.s.name, p.s.kind, p.s.fields)}>{(v) => <code class="var-chip">${v}</code>}</For></dd>
          </Show>
        </dl>
      </li>
    );
  };
  const DeleteButton = (p: { s: SecretInfo }) => (
    <button type="button" class="icon-btn danger" aria-label={`Delete ${p.s.description || p.s.name}`} data-tip="Delete" onClick={() => void remove(p.s)}>
      <Icon name="trash" size={15} />
    </button>
  );
  const Row = (p: { s: SecretInfo }) => {
    const s = () => p.s;
    const only = () => s().bots != null;
    const where = () => whereLabel(s(), security(), machines() ?? []);
    /** What is not as for the others: only some bots, another place than this server. */
    const special = () => [only() && accessLabel(s().bots), (reach(s()).length > 0 || s().on_server === false) && where()].filter(Boolean).join(" · ");
    return (
      <Show
        when={editing() === s().name}
        fallback={
          <Saved s={s()}
            line={<>{special() ? special() + " · " : ""}{s().last_used ? `Used ${whenIn(s().last_used!)}` : "Never used"}</>}
            facts={<>
              <dt>Who</dt>
              <dd class="cred-who" classList={{ only: only(), nobody: accessLabel(s().bots) === "Nobody yet" }}>
                {accessLabel(s().bots)}{accessLabel(s().bots) === "Nobody yet" ? "" : `, ${firstUseLabel(!only() && s().ask)}`}
              </dd>
              <dt>Where</dt>
              <dd class="cred-where" classList={{ loose: reach(s()).length > 0 }}>{where()}</dd>
              <Show when={s().hosts.length}><dt>Sites</dt><dd>{s().hosts.join(", ")}</dd></Show>
            </>}
            actions={<>
              <button type="button" class="icon-btn" aria-label={`Edit ${s().description || s().name}`} data-tip="Edit" onClick={() => edit(s().name)}>
                <Icon name="pencil" size={15} />
              </button>
              <DeleteButton s={s()} />
            </>} />
        }
      >
        <li class="secret-item editing" data-name={s().name}>
          <div class="setting-title">{EDIT_TITLE[s().kind]}</div>
          {editor(s())}
        </li>
      </Show>
    );
  };

  const Roaming = () => (
    <Show when={roaming().length}>
      <div class="setting-row cred-roaming">
        <span class="setting-text setting-help">
          {roaming().length === 1 ? "1 password" : `${roaming().length} passwords`} can be used on {roamingOn().join(", ")} now.
        </span>
        <button type="button" class="btn cred-roaming-fix" disabled={narrowing()} onClick={() => void keepHere()}>
          <Show when={narrowing()}>
            <Spinner size={13} />
          </Show>
          Keep on this server
        </button>
      </div>
    </Show>
  );
  return (
    <div class="stack creds">
      <Show when={security()}>
        {(i) => (
          <>
            <SavingCard info={i()} busy={securityBusy()} onSet={(p) => void setSecurityPatch(p)} />
            <MachinesCard info={i()} machines={machines() ?? []} busy={securityBusy()} onSet={(p) => void setSecurityPatch(p)}><Roaming /></MachinesCard>
          </>
        )}
      </Show>
      {/* Servers without the setting for all of them: what single ones allow is still worth a line. */}
      <Show when={roaming().length && security()?.secret_machines === undefined}><Card><Roaming /></Card></Show>
      <TitlesCard
        list={titles() ?? []}
        onDone={() => {
          void refetch();
          void refetchTitles();
        }}
      />

      <Show when={kept().length}>
        <Scope label={`Kept for one chat · ${kept().length}`} />
        <section class="card cred-group cred-kept" aria-label="Kept for one chat">
          <ul class="secret-list">
            <For each={kept()}>
              {(s) => (
                <Saved s={s} class="kept" line={s.last_used ? `Used ${whenIn(s.last_used)}` : `Typed ${whenIn(s.updated_at)}`}
                  facts={<>
                    <dt>Who</dt>
                    <dd class="cred-who only">
                      <button
                        type="button"
                        class="link-btn cred-chat"
                        onClick={() => {
                          leaveForm(() => { setSettingsTab(null); openSession(s.chat!); });
                        }}
                      >
                        Only “{chatLabel(s.chat!)}”
                      </button>
                      , until it is deleted
                    </dd>
                  </>}
                  actions={<>
                    <button type="button" class="btn cred-keep-save" onClick={() => void keep(s)}>Save</button>
                    <DeleteButton s={s} />
                  </>} />
              )}
            </For>
          </ul>
        </section>
      </Show>

      <div class="setting-head cred-bar" id="saved-password-access" data-setting-anchor tabIndex={-1} role="group" aria-label="Saved passwords and keys">
        <h4 class="setting-scope cred-bar-title">Saved<Show when={saved().length}>{` · ${saved().length}`}</Show></h4>
        <Show when={saved().length > SEARCH_FROM}>
          <label class="cred-search">
            <Icon name="search" size={14} />
            <input
              class="input"
              type="search"
              value={query()}
              placeholder="Search"
              aria-label="Search passwords and keys"
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
          </label>
        </Show>
        <button type="button" class="btn cred-add" aria-haspopup="menu" disabled={adding()} onClick={(e) => addMenu(e.currentTarget)}>
          <Icon name="plus" size={15} />Add
        </button>
      </div>

      <Show when={adding()}>
        <div class="card secret-card">
          <div class="setting-title">{editing() === "new:login" ? "New login" : editing() === "new:token" ? "New key" : "New set of values"}</div>
          {editor()}
        </div>
      </Show>

      <Show when={secrets()} fallback={<Show when={secrets.error} fallback={<div class="empty-state"><Spinner size={20} /></div>}><div class="form-error">{errorMessage(secrets.error)}</div></Show>}>
        <Show
          when={saved().length}
          fallback={
            <Show when={!adding()}>
              <Card class="cred-empty"><p class="setting-help">Nothing yet. What you add here agents can use without ever seeing it.</p></Card>
            </Show>
          }
        >
          <Card class="cred-saved-list">
            <Show when={shown().length} fallback={<p class="setting-help cred-none">Nothing matches “{query().trim()}”.</p>}>
              <For each={GROUPS}>
                {(g) => {
                  const items = () => shown().filter((s) => groupOf(s) === g.id);
                  return (
                    <Show when={items().length}>
                      <section class="cred-group" data-group={g.id} aria-label={g.label}>
                        <h5 class="cred-group-title">
                          {g.label} <span class="cred-count">{items().length}</span>
                        </h5>
                        <ul class="secret-list">
                          <For each={items()}>{(s) => <Row s={s} />}</For>
                        </ul>
                      </section>
                    </Show>
                  );
                }}
              </For>
            </Show>
          </Card>
        </Show>
      </Show>
    </div>
  );
}
