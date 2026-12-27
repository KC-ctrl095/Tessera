// Create or edit a bot. Access comes before how it works and how it looks.
import { scrollBehavior } from "../../lib/motion";
import { For, Show, createEffect, createMemo, createResource, createSignal, type JSX } from "solid-js";
import { dismissPersonalNotice } from "../../lib/personalNotice";
import "../../styles/settings.css";
import "../../styles/bot-editor.css";
import "../../styles/botkit.css";
import "../../styles/ux-bot.css";
import { createStore, reconcile, unwrap } from "solid-js/store";
import type { Bot } from "../../proto/Bot";
import type { Job } from "../../proto/Job";
import type { PermissionMode } from "../../proto/PermissionMode";
import type { ToolPreset } from "../../proto/ToolPreset";
import { permissionOptions, confirmYolo, permissionInfo } from "../../lib/actions";
import { deleteBot, saveBot } from "../../lib/botActions";
import { describeSchedule } from "../../lib/schedule";
import { api, botById, defaultModel, findModel, modelLabel, startFolder, state } from "../../lib/store";
import { clampThinking, genericThinking, shortLabel, thinkingOptions } from "../../lib/thinking";
import { browseDir, confirmDialog, errorMessage, setBotEditor, toast } from "../../lib/ui";
import { RpcError } from "../../lib/transport";
import { holdUnsaved, leaveForm, withNewer } from "../../lib/unsaved";
import { plural, tildify, touchUi } from "../../lib/util";
import { openBot } from "../../lib/workspace";
import { BotAvatar, botKnowledge, botStarters, type BotX, botColor } from "../bots";
import { BOT_TEMPLATES, type BotTemplate } from "./templates";
import { BOT_COLORS, PERSONALITY_PRESETS, PRESET_TOOLS, TOOL_NAMES, TOOL_PRESETS } from "./presets";
import { ALL_AVATARS, AvatarPicker, resolveAvatar } from "../../avatars";
import { Icon, Spinner } from "../icons";
import { JobEditor, emptyJob } from "../JobEditor";
import { BotTasks } from "./BotTasks";
import { Choose, ChooseModel, Field, More, showField } from "../form";
import { Modal } from "../primitives";
import { ChoiceList, Row, SwitchRow } from "../settings/kit";
import { CHAT_ACCESS_CHOICES, CHAT_ACCESS_TITLE, PROFILE_HELP, chatAccessChoice, recallConfigured, supportsChatAccess } from "./chatAccess";
import { KnowledgeEditor } from "./Knowledge";
import { BotCredentials, applyKept } from "./BotCredentials";
import { BotMachines } from "./BotMachines";
import { BotFold } from "./BotFold";

const RESERVED = new Set(["user", "you", "all", "everyone", "here", "tessera", "main"]);

function normalizeHandle(s: string): string {
  return s
    .trim()
    .replace(/^@+/, "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 24);
}

/** Starters: at most this many. */
const MAX_STARTERS = 4;

/**
 * A duty drafted in the form, created once the bot is saved. `job.id` is only a local key until then.
 * `inherit`: never opened in the editor, so it follows the bot's home folder and permissions.
 */
interface Draft {
  job: Job;
  tpl?: boolean;
  inherit?: boolean;
  error?: string;
}

let draftSeq = 0;
const draftKey = () => `draft-${++draftSeq}`;

/** The draft as it will be created for `bot`. */
function dutyFor(d: Draft, bot: Bot): Job {
  if (!d.inherit) return d.job;
  const { cwd, permission } = emptyJob(bot);
  return { ...d.job, cwd, permission };
}

const templateDraft = (d: NonNullable<BotTemplate["duty"]>): Draft => ({
  job: { ...emptyJob(), id: draftKey(), name: d.name, schedule: d.schedule, prompt: d.prompt },
  tpl: true,
  inherit: true,
});

/** `want`, or any other picture, that no bot has yet (as long as there is one). */
function freeAvatar(want?: string): string {
  const all = ALL_AVATARS.map((a) => `m:${a.id}`), taken = new Set(state.bots.map((x) => resolveAvatar(x.avatar, x.id)));
  if (want && !taken.has(want)) return want;
  const free = all.filter((v) => !taken.has(v)), from = free.length ? free : all;
  return from[Math.floor(Math.random() * from.length)];
}

function blankBot(): BotX {
  return {
    id: "",
    name: "",
    handle: "",
    avatar: freeAvatar(),
    color: BOT_COLORS[Math.floor(Math.random() * BOT_COLORS.length)],
    role: "",
    personality: "",
    instructions: "",
    permission: "default",
    tools: "assistant",
    allowed_tools: [],
    own_memory: true,
    read_other_chats: false,
    share_user_profile: true,
    can_message: [],
    knowledge: [],
    starters: [],
    // Least privilege: no machine until the user picks one (the server does the same).
    machines: { default: "no_access", each: {} },
    // Likewise none of the passwords open to any chat until switched on.
    secrets: { default: false, each: {} },
    created_at: 0,
    updated_at: 0,
  };
}

/** A handle like `want` that no other bot has (`sage`, `sage-2`, …). */
function freeHandle(want: string, selfId: string): string {
  const taken = (h: string) => RESERVED.has(h) || state.bots.some((x) => x.id !== selfId && x.handle.toLowerCase() === h);
  if (!taken(want)) return want;
  for (let i = 2; i < 100; i++) if (!taken(`${want}-${i}`)) return `${want}-${i}`;
  return want;
}

/** A new bot needs a name and what it is for. All else has a careful default, one press away. */
const Rest = (props: { fold: boolean; summary: string; open: boolean; onToggle: (open: boolean) => void; children: JSX.Element }) => (
  <Show when={props.fold} fallback={props.children}><More summary={props.summary} open={props.open} onToggle={props.onToggle}>{props.children}</More></Show>
);

export function BotForm(props: { id: string | null; template?: string | null; target?: string; fromProfile?: boolean }) {
  const existing = botById(props.id);
  const initial: BotX = existing ? structuredClone(unwrap(existing)) : blankBot();
  if (!Array.isArray(initial.knowledge)) initial.knowledge = [];
  initial.starters = botStarters(initial);
  // Old single letters show as a stable portrait; saving makes that one permanent.
  initial.avatar = resolveAvatar(initial.avatar, initial.id || initial.name);
  const [b, setB] = createStore<BotX>(initial);
  /** The template a new bot started from. */
  const [picked, setPicked] = createSignal<string | null>(null);
  /** Duties added before the bot exists (a template's duty starts here too); the ones that couldn't be created stay. */
  const [drafts, setDrafts] = createSignal<Draft[]>([]);
  const template = () => BOT_TEMPLATES.find((t) => t.id === picked());
  const applyTemplate = (id: string | null) => {
    setPicked(id);
    const t = BOT_TEMPLATES.find((x) => x.id === id);
    const base = blankBot();
    const next: BotX = { ...base, ...(t?.bot ?? {}), avatar: t?.bot.avatar ? freeAvatar(t.bot.avatar) : base.avatar, starters: [...(t?.bot.starters ?? [])], knowledge: [...b.knowledge] };
    setB(reconcile(next));
    setDrafts((l) => l.filter((d) => !d.tpl));
    if (t?.bot.name) {
      setB("handle", freeHandle(normalizeHandle(t.bot.name), ""));
      setHandleTouched(true);
    } else setHandleTouched(false);
  };
  /** The name for mentions that came from its name (`sage`, `sage-2`) goes along with a new one, one that somebody chose stays. */
  const was = { name: initial.name, handle: initial.handle };
  const [handleTouched, setHandleTouched] = createSignal(!!existing && was.handle.replace(/-[2-9]$/, "") !== normalizeHandle(was.name).replace(/-[2-9]$/, ""));
  if (!existing && props.template) applyTemplate(props.template);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [duty, setDuty] = createSignal<Job | null>(null);
  const [dutyDirty, setDutyDirty] = createSignal(false);
  /** Passwords kept for certain bots switched here, waiting for Save (name → this bot can use it). */
  const [keptChanges, setKeptChanges] = createSignal<Record<string, boolean>>({});
  const [savedSecrets, setSavedSecrets] = createSignal(structuredClone(initial.secrets));
  const [credsReload, setCredsReload] = createSignal(0);
  let dutiesEl: HTMLDivElement | undefined;
  let form!: HTMLDivElement;
  const [more, setMore] = createSignal(!!props.template || !!props.target);
  const [looks, setLooks] = createSignal(false);
  const showLooks = () => {
    setMore(true);
    setLooks(true);
    requestAnimationFrame(() => form.querySelector('[data-bot-section="appearance"]')?.scrollIntoView({ block: "start", behavior: scrollBehavior() }));
  };
  const [revealDuties, setRevealDuties] = createSignal(false);
  const [tried, setTried] = createSignal(false);
  const botId = () => b.id || props.id || "";
  const close = () => setBotEditor(null);
  const snapshot = () => JSON.stringify(b);
  let savedForm = snapshot();
  let templateForm = savedForm;
  const dirty = () => snapshot() !== savedForm || !!drafts().length || dutyDirty() || Object.keys(keptChanges()).length > 0;
  const [confirming, setConfirming] = createSignal(false);
  const confirm = async (spec: Parameters<typeof confirmDialog>[0]) => {
    if (confirming()) return false;
    setConfirming(true);
    try { return await confirmDialog(spec); }
    finally { setConfirming(false); }
  };
  holdUnsaved(dirty);
  const leave = () => busy() || leaveForm(close);
  const chooseTemplate = async (id: string | null) => {
    if (id === picked() || dutyDirty() || busy()) return;
    if ((snapshot() !== templateForm || Object.keys(keptChanges()).length > 0 || drafts().some((d) => d.tpl)) && !await confirm({
      title: "Replace these bot settings?", body: "Changing the template replaces your bot edits and removes the template task. Linked notes and other task drafts stay.", confirmLabel: "Change template", cancelLabel: "Keep editing",
    })) return;
    applyTemplate(id);
    setKeptChanges({});
    templateForm = snapshot();
  };

  const separateAccess = () => supportsChatAccess(state.server, existing);
  // Older servers omit the shelf. Older bot records on a new server may also omit their choice.
  const [personal] = createResource(
    () => state.conn.state === "connected" && (state.conn.serverId ?? state.conn.endpoint ?? true),
    () => api.getMemory().then((m) => ({ available: m.personal !== undefined, notice: m.existing_bots_keep_personal }), () => undefined),
  );
  const personalAvailable = () => state.conn.state === "connected" && !personal.loading && personal()?.available === true;
  createEffect(() => {
    if (existing && b.share_user_profile && personalAvailable() && personal()?.notice) dismissPersonalNotice();
  });
  const recallHelp = () => recallConfigured(b) ? "Never includes private chats or Tessera’s internal chats." : "Looking back is off in Available tools. This choice applies if you turn it on.";
  const memoryHelp = () => separateAccess()
    ? "When off, uses shared work memory."
    : "Off shares work memory and lets it read your other non-private chats.";
  const changeAccess = async (value: "own" | "other") => {
    if (value === chatAccessChoice(b)) return;
    if (value === "other" && !await confirm({ title: "Let this bot read your other chats?", body: "After you save, this also applies to its scheduled work. Private chats and Tessera’s internal chats stay out. This does not change work memory or profile sharing.", confirmLabel: "Allow other chats" })) return;
    setB("read_other_chats", value === "other");
  };
  const changeMemory = async (own: boolean) => {
    if (!separateAccess() && !own && !await confirm({ title: "Share work memory and chat history?", body: "After you save, this bot can read and update shared work memory and look back at your other non-private chats. Existing memory stays where it is.", confirmLabel: "Share memory and history" })) return;
    // An older record should keep its displayed chat access when just its memory changes.
    if (separateAccess() && b.read_other_chats == null) setB("read_other_chats", !b.own_memory);
    setB("own_memory", own);
  };

  const handle = () => (handleTouched() ? normalizeHandle(b.handle) : b.name.trim() === was.name ? was.handle : freeHandle(normalizeHandle(b.name), botId()));
  const handleError = () => {
    const h = handle();
    if (!h) return b.name.trim() ? "Letters, digits, - or _" : null;
    if (RESERVED.has(h)) return `@${h} is reserved`;
    if (state.bots.some((x) => x.id !== botId() && x.handle.toLowerCase() === h)) return `@${h} is already taken`;
    return null;
  };
  const nameError = () => (tried() && !b.name.trim() ? "Give your bot a name." : null);
  const others = createMemo(() => state.bots.filter((x) => x.id !== botId()));
  const duties = createMemo(() => state.jobs.filter((j) => botId() && j.bot_id === botId()));
  const anyMessage = () => b.can_message.includes("*");
  const preview = (): BotX => ({ ...b, handle: handle(), name: b.name.trim() || "Your bot" });
  const draftJobs = createMemo(() => drafts().map((d) => dutyFor(d, preview())));
  const templateTask = createMemo(() => {
    const draft = drafts().find((d) => d.tpl);
    return draft && dutyFor(draft, b);
  });
  const permission = () => permissionInfo(b.permission);
  const draftErrors = createMemo(() => Object.fromEntries(drafts().flatMap((d) => (d.error ? [[d.job.id, d.error]] : []))));
  /** The duty being edited is a draft (not yet on the server). */
  const drafting = () => !botId() || drafts().some((d) => d.job.id === duty()?.id);
  const dutyCount = () => duties().length + drafts().length;
  const newDuty = () => setDuty(emptyJob(botById(botId()) ?? preview()));
  // A task takes the form's place while it is edited: back here, everything is as it was left.
  const closeDuty = () => {
    setDuty(null);
    requestAnimationFrame(() => dutiesEl?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true }));
  };
  const leaveDuty = () => leaveForm(closeDuty, dutyDirty);
  const removeDraft = (j: Job) => setDrafts((l) => l.filter((d) => d.job.id !== j.id));
  const toggleDraft = (j: Job, enabled: boolean) => setDrafts((l) => l.map((d) => (d.job.id === j.id ? { ...d, job: { ...d.job, enabled } } : d)));
  /** From the duty editor: kept as a draft until the bot exists; once it does, a duty that failed is saved now. */
  const submitDuty = async (job: Job) => {
    if (botId()) {
      await api.saveJob({ ...job, id: "", bot_id: botId() });
      removeDraft(job);
      toast({ level: "success", message: `${b.name} has a new task`, timeout: 2000 });
    } else if (drafts().some((d) => d.job.id === job.id)) {
      setDrafts((l) => l.map((d) => (d.job.id === job.id ? { ...d, job, inherit: false, error: undefined } : d)));
    } else setDrafts((l) => [...l, { job: { ...job, id: draftKey() } }]);
  };
  // "Create a folder for this bot": ~/<its name> on the server, made right here (no terminal).
  const homeParent = () => startFolder() ?? "~";
  const homeFolderName = () => b.name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "bot";
  const homeMaking = () => tildify(`${homeParent()}/${homeFolderName()}`, state.server?.home);
  const [homeBusy, setHomeBusy] = createSignal(false);
  const [homeError, setHomeError] = createSignal<string | null>(null);
  /** A folder of that name that was already there (offered, never taken without a click). */
  const [homeThere, setHomeThere] = createSignal<string | null>(null);
  const makeHome = async () => {
    if (homeBusy()) return;
    const name = homeFolderName();
    setHomeBusy(true);
    setHomeError(null);
    setHomeThere(null);
    try {
      const made = await api.createDir(homeParent(), name);
      setB("cwd", made.path);
      toast({ level: "success", message: `Made ${tildify(made.path, state.server?.home)}`, timeout: 2400 });
    } catch (e) {
      setHomeError(errorMessage(e));
      if (e instanceof RpcError && e.code === "conflict") {
        const same = (await api.listDir(homeParent()).catch(() => null))?.find((x) => x.name === name && x.is_dir);
        if (same) setHomeThere(same.path);
      }
    } finally {
      setHomeBusy(false);
    }
  };
  const setStarter = (i: number, v: string) => setB("starters", (l) => (l ?? []).map((x, j) => (j === i ? v : x)));
  /** The model this bot will actually use, and the thinking modes it offers. */
  const effModel = () => findModel(b.model ?? defaultModel());
  /** Its open chats on another model than the one the select shows (the draft, else the
   *  server default). Some were picked there by a person, others haven't switched yet (a
   *  bot's chats follow its model at their next message): the count says neither. Unknown for a role. */
  const otherModel = createMemo(() => {
    const shown = botId() ? (b.model ?? state.server?.default_model) : null;
    if (!shown || shown.provider === "@") return 0;
    return Object.values(state.sessions).filter(({ info: i }) => i.bot_id === botId() && !i.archived
      && (i.model.provider !== shown.provider || i.model.model !== shown.model)).length;
  });
  const thinkOpts = createMemo(() => thinkingOptions(effModel()));
  const modelWords = () => {
    const level = b.thinking ?? effModel()?.default_thinking, label = level && (thinkOpts().find((o) => o.level === level)?.label ?? genericThinking(level).label);
    return `${b.model ? modelLabel(b.model) : modelLabel(defaultModel())}${thinkOpts().length && label ? ` · Thinking: ${shortLabel(label)}` : ""}`;
  };
  const setModel = (m: Bot["model"]) => {
    setB("model", m);
    // Keep a chosen thinking level valid for the new model.
    if (b.thinking) {
      const info = findModel(m ?? defaultModel());
      const opts = thinkingOptions(info);
      setB("thinking", opts.length ? clampThinking(b.thinking, opts, info?.default_thinking) : undefined);
    }
  };

  const setTools = (t: ToolPreset) => {
    if (t === "custom" && b.tools !== "custom" && !b.allowed_tools.length) setB("allowed_tools", [...PRESET_TOOLS[b.tools as Exclude<ToolPreset, "custom">]]);
    setB("tools", t);
  };
  const noteAdded = () => botKnowledge(b).length > 0 && !configuredTools().includes("note");
  const configuredTools = () => b.tools === "custom" ? b.allowed_tools : PRESET_TOOLS[b.tools];
  const effectiveTools = createMemo(() => [...new Set([...configuredTools(), ...(noteAdded() ? ["note"] : [])])]);
  const toggleTool = (name: string) =>
    setB("allowed_tools", (l) => (l.includes(name) ? l.filter((x) => x !== name) : [...l, name]));
  const toggleMsg = (h: string) => setB("can_message", (l) => (l.includes(h) ? l.filter((x) => x !== h) : [...l.filter((x) => x !== "*"), h]));

  const save = async (then: "stay" | "chat" | "close") => {
    setTried(true);
    setError(null);
    if (busy() || confirming()) return;
    // What is missing is said where it is missing.
    if (nameError()) return showField(form, "name");
    if (handleError()) {
      setMore(true);
      return showField(form, "handle");
    }
    setBusy(true);
    try {
      const bot: BotX = withNewer<BotX>({
        ...structuredClone(unwrap(b)),
        name: b.name.trim(),
        handle: handle(),
        avatar: b.avatar,
        role: b.role.trim(),
        personality: b.personality.trim(),
        instructions: b.instructions.trim(),
        allowed_tools: b.tools === "custom" ? [...b.allowed_tools] : [],
        knowledge: [...botKnowledge(b)],
        starters: (b.starters ?? []).map((x) => x.trim()).filter(Boolean).slice(0, MAX_STARTERS),
      }, JSON.parse(savedForm) as BotX, botById(b.id));
      if (!bot.cwd?.trim()) delete bot.cwd;
      if (!bot.model) delete bot.model;
      if (!bot.thinking) delete bot.thinking;
      if (!supportsChatAccess(state.server, existing)) delete bot.read_other_chats;
      if (!personalAvailable()) delete bot.knows_personal;
      const saved = await saveBot(bot);
      const fresh = !existing && !b.id;
      if (then === "stay") setMore(true);
      setB({ ...structuredClone(saved), knowledge: botKnowledge(saved), starters: (saved as BotX).starters ?? bot.starters });
      savedForm = snapshot();
      setSavedSecrets(saved.secrets);
      setHandleTouched(true);
      // Passwords kept for certain bots: what was switched here goes to their lists, now that the bot exists.
      const pending = keptChanges();
      const keptFailed = await applyKept(saved.id, pending).catch(() => Object.keys(pending));
      setKeptChanges({});
      setCredsReload((n) => n + 1);
      // The drafted duties are created with it (once). One that fails stays in the list with its reason.
      let made = 0;
      if (fresh) {
        setDuty(null);
        const left: Draft[] = [];
        for (const d of drafts()) {
          try {
            await api.saveJob({ ...dutyFor(d, saved), id: "", bot_id: saved.id });
            made++;
          } catch (e) {
            left.push({ ...d, error: errorMessage(e) });
          }
        }
        setDrafts(left);
        if (left.length) {
          setError(`${saved.name} is saved, but ${left.length === 1 ? "a task" : `${left.length} tasks`} couldn't be added. They're listed under Scheduled tasks: fix and save each again.`);
          setRevealDuties(true);
          requestAnimationFrame(() => dutiesEl?.scrollIntoView({ block: "nearest", behavior: scrollBehavior() }));
          return;
        }
      }
      if (keptFailed.length) {
        setError(`${saved.name} is saved, but who can use ${keptFailed.join(", ")} couldn't be changed. Switch ${keptFailed.length === 1 ? "it" : "them"} again and save.`);
        return;
      }
      const created = `${saved.name} created${made ? ` with ${plural(made, "task", "tasks")}` : ""}`;
      if (then === "chat") {
        close();
        // A test drive starts fresh, so it shows the bot as it is now.
        openBot(saved.id, { newPane: true, fresh: true });
        if (made) toast({ level: "success", message: created, timeout: 2400 });
      } else if (then === "close") {
        close();
        // A test drive starts fresh, so it shows the bot as it is now.
        toast({ level: "success", message: `${saved.name} saved`, timeout: 5000, action: { label: "New chat", run: () => openBot(saved.id, { newPane: true, fresh: true }) } });
      } else toast({ level: "success", message: created, timeout: 2400 });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const cur = botById(botId());
    if (cur && (await deleteBot(cur))) close();
  };

  const Handle = () => (
    <Field label="Name for @mentions" name="handle" wrong={handleError()}>
      <div class="be-handle" classList={{ invalid: !!handleError() }}>
        <span>@</span>
        <input id="be-handle" aria-label="Name for @mentions" value={handle()} placeholder="nova" spellcheck={false} autocapitalize="off" autocomplete="off"
          onInput={(e) => {
            // (In this order: the other way round the field says the old one again before it is read.)
            setB("handle", e.currentTarget.value);
            setHandleTouched(true);
          }} />
      </div>
    </Field>
  );
  return (
    <Modal onClose={() => duty() ? (leaveDuty(), true) : leave()} title={duty() ? `${duty()!.id ? "Edit task" : "New task"} for ${b.name.trim() || "your bot"}` : existing ? `Edit ${existing.name}` : "New bot"} size="lg" class="form-modal bot-editor"
      initialFocus={props.target ? `#${CSS.escape(props.target)}` : existing || touchUi() ? ".form-body" : "#be-name"}>
      <Show when={duty()}>
        {(task) => (
          <JobEditor job={task()} onDone={closeDuty} onCancel={leaveDuty} lockBot bot={preview()} error={draftErrors()[task().id]} onDirty={setDutyDirty}
            onSubmit={drafting() ? submitDuty : undefined} saveLabel={drafting() && !botId() ? (task().id ? "Update task" : "Add task") : undefined} />
        )}
      </Show>
      <div class="be form" ref={form} style={{ "--bot": botColor(b.color) }} hidden={!!duty()}>
        <div class="be-form form-body" tabIndex={-1}>
          <div class="form-column">
          <section class="be-sec be-sec-id">
            <div class="be-id">
              <button type="button" class="be-portrait" aria-label="Change its look" data-tip="Change its look" onClick={showLooks}><BotAvatar bot={preview()} size={62} /></button>
              <div class="be-id-fields">
                <Field label="Name" name="name" class="be-name-field" wrong={nameError()}>
                  <input id="be-name" class="input be-name" aria-label="Name" value={b.name} maxLength={40} placeholder="Nova" autocomplete="off" onInput={(e) => setB("name", e.currentTarget.value)} />
                </Field>
                <Show when={existing}><Handle /></Show>
              </div>
            </div>
            <Field label="What is this bot for?">
              <textarea class="input be-purpose" aria-label="What is this bot for?" rows={2} value={b.role} maxLength={120} placeholder="Personal assistant, plans your day, email, reminders" onInput={(e) => setB("role", e.currentTarget.value)} />
            </Field>
          </section>

          <Rest fold={!existing} open={more()} onToggle={setMore} summary={[template()?.label, separateAccess() && (b.read_other_chats ? "Reads your other chats" : "Reads only its own chats")].filter(Boolean).join(" · ")}>
          <Show when={!existing}><section class="be-sec"><Handle /></section></Show>
          <Show when={!existing && !b.id}>
            <BotFold section="templates" class="be-templates" title="Start from a template"
              answer={template()?.label ?? "From scratch"}>
              <div class="tpl-grid" role="radiogroup" aria-label="Start from a template">
                <For each={BOT_TEMPLATES}>
                  {(t) => (
                    <button type="button" role="radio" class="tpl-card" aria-checked={picked() === t.id} classList={{ on: picked() === t.id }} style={{ "--bot": botColor(t.bot.color) }} onClick={() => void chooseTemplate(t.id)}>
                      <span class="tpl-icon">
                        <Icon name={t.icon} size={16} />
                      </span>
                      <span class="tpl-text">
                        <span class="tpl-label">{t.label}</span>
                        <span class="tpl-blurb">{t.blurb}</span>
                      </span>
                    </button>
                  )}
                </For>
                <button type="button" role="radio" class="tpl-card blank" aria-checked={picked() === null} classList={{ on: picked() === null }} onClick={() => void chooseTemplate(null)}>
                  <span class="tpl-icon">
                    <Icon name="plus" size={16} />
                  </span>
                  <span class="tpl-text">
                    <span class="tpl-label">From scratch</span>
                    <span class="tpl-blurb">An empty bot to shape yourself.</span>
                  </span>
                </button>
              </div>
            </BotFold>
            <Show when={template()?.duty}>
              {(d) => (
                <div class="bot-template-task">
                  <label class="tpl-duty">
                    <input
                      type="checkbox"
                      checked={!!templateTask()}
                      onChange={(e) => {
                        const on = e.currentTarget.checked;
                        setDrafts((l) => (on ? [templateDraft(d()), ...l] : l.filter((x) => !x.tpl)));
                      }}
                    />
                    <span>
                      <strong>Add {templateTask()?.name ?? d().name} when I create this bot</strong>
                      <span class="setting-help">
                        {templateTask()?.enabled === false && "Paused · "}{describeSchedule(templateTask()?.schedule ?? d().schedule)} in the server’s time zone.
                        Each run starts a new chat. Model fees may apply.
                      </span>
                    </span>
                  </label>
                  <details class="bot-detail">
                    <summary>Task details <Icon name="chevronRight" size={13} /></summary>
                    <div class="setting-help">
                      “{templateTask()?.prompt ?? d().prompt}” Runs with {permissionInfo(templateTask()?.permission ?? b.permission).label} permissions unless you edit the task.
                    </div>
                  </details>
                </div>
              )}
            </Show>
          </Show>

          <section class="be-sec bot-access" aria-label="What this bot can read and use">
            <Show when={separateAccess()}>
              <Row id="bot-chat-access" title={CHAT_ACCESS_TITLE} help={recallHelp()} col
                details="Applies when the bot looks up past chats, including during scheduled tasks. It can still read the chat or channel it is answering in. Narrowing access does not undo facts already saved. Changing access does not move memory or change profile sharing.">
                <ChoiceList label={CHAT_ACCESS_TITLE} options={CHAT_ACCESS_CHOICES} value={chatAccessChoice(b)} onChange={changeAccess} busy={confirming() || busy()} />
              </Row>
            </Show>
            <SwitchRow id={separateAccess() ? "bot-work-memory" : "bot-chat-access"} title="Separate memory" help={memoryHelp()}
              checked={b.own_memory} onChange={changeMemory} disabled={confirming() || busy()} />
            <SwitchRow id="bot-share-profile" title="Share my profile" help={PROFILE_HELP}
              checked={b.share_user_profile} onChange={(v) => setB("share_user_profile", v)} />
            <Show when={b.share_user_profile && personalAvailable()}>
              <SwitchRow id="bot-knows-personal" title="Include personal entries"
                help="Money, health, identifiers and the like. Off: only what every assistant may know."
                checked={b.knows_personal === true} onChange={(v) => setB("knows_personal", v)} disabled={busy()} />
            </Show>
          </section>
          <BotFold section="knowledge" title="Knowledge" id="bot-knowledge" reveal={props.target === "bot-knowledge"}
            answer={botKnowledge(b).length ? plural(botKnowledge(b).length, "linked note", "linked notes") : "None"}>
            <KnowledgeEditor ids={botKnowledge(b)} onChange={(ids) => setB("knowledge", ids)} botName={b.name.trim() || "Bot"} />
          </BotFold>
          <BotCredentials
            reveal={props.target === "bot-passwords"}
            botId={botId() || null}
            botName={b.name.trim() || "This bot"}
            value={b.secrets}
            savedValue={savedSecrets()}
            onChange={(v) => setB("secrets", v)}
            kept={keptChanges()}
            onKept={(name, on) => setKeptChanges((k) => ({ ...k, [name]: on }))}
            reload={credsReload()}
          />

          {/* Machines: what it may do on each of the user's machines (bot/BotMachines.tsx) */}
          <BotMachines reveal={props.target === "bot-computers"} value={b.machines} onChange={(v) => setB("machines", v)} botId={botId() || null} handle={handle()} name={b.name.trim() || "This bot"} />

          <BotFold section="tools" title="Available tools" id="bot-tools" reveal={props.target === "bot-tools"}
            answer={`${TOOL_PRESETS.find((t) => t.value === b.tools)?.label} · ${b.tools === "full" ? "all enabled tools" : plural(effectiveTools().length, "tool", "tools")}${noteAdded() ? " (includes linked notes)" : ""}`}>
            <div class="field">
              <p class="muted small be-note">Tools are not permission to use a computer or a password. The model and server can limit what is available in a chat.</p>
              <Show when={noteAdded()}><p class="small bot-note-add">Read and write notes is included automatically because you linked notes.</p></Show>
              <Show when={b.share_user_profile && !effectiveTools().includes("memory")}><p class="muted small be-note">Profile sharing still applies. It does not turn on the memory or notes tool.</p></Show>
              <div class="tool-presets" role="radiogroup" aria-label="Tool preset">
                <For each={TOOL_PRESETS}>
                  {(t) => (
                    <>
                      <button type="button" role="radio" class="tool-preset" aria-checked={b.tools === t.value} classList={{ active: b.tools === t.value }} onClick={() => setTools(t.value)}>
                        <span class="tp-label">{t.label}</span>
                        <span class="tp-desc">{t.desc}</span>
                      </button>
                      <Show when={b.tools === t.value && t.value === "full"}>
                        <span class="bot-tool-list muted small">Includes notes and memory, plus tools enabled on your server.</span>
                      </Show>
                      <Show when={b.tools === t.value && t.value !== "custom" && t.value !== "full"}>
                        <details class="bot-detail bot-tool-list">
                          <summary>View {effectiveTools().length} {t.label} tools <Icon name="chevronRight" size={13} /></summary>
                          <ul class="setting-help">
                            <For each={effectiveTools()}>{(name) => <li>{TOOL_NAMES.find((tool) => tool.name === name)?.desc ?? name}</li>}</For>
                          </ul>
                        </details>
                      </Show>
                    </>
                  )}
                </For>
              </div>
              <Show when={b.tools === "custom"}>
                <div class="tool-checks">
                  <For each={TOOL_NAMES}>
                    {(t) => (
                      <label class="tool-check" classList={{ on: effectiveTools().includes(t.name) }}>
                        <input type="checkbox" checked={effectiveTools().includes(t.name)} disabled={t.name === "note" && noteAdded()} onChange={() => toggleTool(t.name)} />
                        <span class="mono">{t.name}</span>
                        <span class="muted small">{t.name === "note" && noteAdded() ? `${t.desc} · Linked notes` : t.desc}</span>
                      </label>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </BotFold>
          <BotFold section="contacts" title="Bots it may contact"
            answer={anyMessage() ? "Any bot" : b.can_message.length ? plural(b.can_message.length, "bot", "bots") : "None"}>
            <p class="muted small be-note">You can watch these bot-to-bot chats. The other bot uses its own access.</p>
            <div class="preset-row">
              <button type="button" class="chip" classList={{ active: anyMessage() }} onClick={() => setB("can_message", anyMessage() ? [] : ["*"])}>
                <Icon name="users" size={14} /> Any bot, including future bots
              </button>
              <For each={others()}>
                {(o) => (
                  <button
                    type="button"
                    class="chip msg-chip"
                    classList={{ active: anyMessage() || b.can_message.includes(o.handle) }}
                    disabled={anyMessage()}
                    onClick={() => toggleMsg(o.handle)}
                  >
                    <BotAvatar bot={o} size={16} /> {o.name}
                  </button>
                )}
              </For>
              <Show when={!others().length}>
                <span class="muted small">No other bots yet.</span>
              </Show>
            </div>
            <SwitchRow title="Accept work from chats and bots" help={b.askable === false
              ? "Chats and bots cannot hand it work. This does not remove it from channels."
              : "It handles requests with its own access, which may be more than the sender’s."}
              checked={b.askable !== false} onChange={(v) => setB("askable", v)} />
          </BotFold>
          <BotFold section="working" title="How it works" reveal={props.target === "bot-model" || props.target === "bot-starting-folder"}
            answer={[modelLabel(b.model ?? defaultModel()), b.permission !== "default" && permission().label, b.cwd?.trim() && tildify(b.cwd.trim(), state.server?.home)].filter(Boolean).join(" · ")}>
            <Field label="Model" id="bot-model">
              <ChooseModel label="Model" known={false} words={modelWords()} note={b.model || b.thinking ? undefined : "Server default"} model={b.model && b.model.provider !== "@" ? b.model : null}
                first={[{ label: `Server default (${modelLabel(defaultModel())})`, chosen: !b.model, onSelect: () => { setModel(undefined); setB("thinking", undefined); } }]}
                thinking={thinkOpts().length ? { level: b.thinking ?? effModel()?.default_thinking ?? thinkOpts()[0].level, options: thinkOpts(), fallback: effModel()?.default_thinking } : undefined}
                onModel={setModel} onThinking={(level) => setB("thinking", level)} />
              <span class="field-help bot-model-help">
                Its chats switch to this at their next message, except chats where you picked another model.
                {/* A fragment keeps the count live: Show calls its child once, untracked. */}
                <Show when={otherModel()}>{(n) => <>{` ${plural(n(), "chat is", "chats are")} on another model now.`}</>}</Show>
              </span>
            </Field>
            <Field label="When should it ask you?" class="bot-permission">
              <Choose<PermissionMode> label={`When should it ask you?: ${permission().label}`} value={b.permission} onChange={async (v) => { if (await confirmYolo(v, "this bot")) setB("permission", v); }}
                options={permissionOptions().map((o) => ({ ...o, description: permissionInfo(o.value).short }))}>
                <Icon name={permission().icon} size={15} /> {permission().label}
              </Choose>
              <details class="bot-detail field-help">
                <summary><span classList={{ "yolo-text": b.permission === "auto" }}>{permission().short}.</span> <span>Details</span> <Icon name="chevronRight" size={13} /></summary>
                <Show when={permission().short !== permission().desc}>{permission().desc.replace(`${permission().short}. `, "")}.</Show>{" "}
                A scheduled task can have its own.
              </details>
            </Field>
            <Field label="Starting folder on the server">
              <div class="form-folder bot-folder-line">
                <div class="bot-folder-input">
                  <input id="bot-starting-folder" class="input mono" aria-label="Starting folder on the server" title={b.cwd} dir="ltr" value={b.cwd ?? ""} placeholder={startFolder() ?? "~"} onInput={(e) => setB("cwd", e.currentTarget.value || undefined)} spellcheck={false} autocapitalize="off" />
                  <Show when={b.cwd}><span class="bot-folder-tail mono" aria-hidden="true"><span>{b.cwd}</span></span></Show>
                </div>
                <button type="button" class="icon-btn" aria-label="Choose a folder" data-tip="Choose a folder" onClick={async () => {
                  const p = await browseDir(b.cwd || startFolder() || "/", `${b.name || "Bot"}’s starting folder`);
                  if (p) setB("cwd", p);
                }}><Icon name="folder" size={16} /></button>
              </div>
              <span class="field-help">New chats start here unless you choose another folder. This does not limit where the bot can work.</span>
            </Field>
            <Show when={!b.cwd?.trim()}>
              <div class="be-home-new">
                <Show when={b.name.trim()} fallback={<span class="muted small">Name your bot above and Tessera can make a folder for it.</span>}>
                  <span class="muted small">Creates a folder immediately. Cancel does not remove it.</span>
                  <button type="button" class="btn btn-sm be-home-btn" disabled={homeBusy()} onClick={() => void makeHome()}>
                    <Show when={homeBusy()} fallback={<Icon name="plus" size={14} />}>
                      <Spinner size={13} />
                    </Show>
                    <span>Create {homeMaking()} now</span>
                  </button>
                </Show>
              </div>
            </Show>
            <Show when={homeError() && !b.cwd?.trim()}>
              <div class="be-home-note danger-text small" role="alert">
                {homeError()}
                <Show when={homeThere()}>
                  {" "}
                  <button
                    type="button"
                    class="link-btn"
                    onClick={() => {
                      setB("cwd", homeThere()!);
                      setHomeError(null);
                      setHomeThere(null);
                    }}
                  >
                    Use {tildify(homeThere()!, state.server?.home)}
                  </button>
                </Show>
              </div>
            </Show>
          </BotFold>
          <BotFold section="instructions" title="Instructions and first messages"
            answer={[(b.instructions.trim() || b.personality.trim()) && "Instructions set", !!b.starters?.length && plural(b.starters.length, "first message", "first messages")].filter(Boolean).join(" · ") || "None"}>
            <h3 class="be-h">How to answer</h3>
            <div class="preset-row">
              <For each={PERSONALITY_PRESETS}>
                {(p) => (
                  <button type="button" class="chip" classList={{ active: b.personality === p.text }} onClick={() => setB("personality", p.text)}>
                    {p.label}
                  </button>
                )}
              </For>
            </div>
            <textarea
              class="input"
              rows={3}
              value={b.personality}
              placeholder="How does it talk? e.g. Warm, friendly and to the point."
              aria-label="How to answer"
              onInput={(e) => setB("personality", e.currentTarget.value)}
            />
            <label class="field">
              <span class="field-label">Instructions</span>
              <textarea
                class="input"
                rows={4}
                value={b.instructions}
                placeholder="What is it responsible for? e.g. Keep my calendar tidy, sort email by urgency, never book meetings before 10:00."
                onInput={(e) => setB("instructions", e.currentTarget.value)}
              />
            </label>
            <h3 class="be-h">Suggested first messages</h3>
            <p class="muted small be-note">Shown on a new chat with {b.name.trim() || "the bot"}, one tap to send. They do not run on a schedule.</p>
            <div class="starters">
              <For each={b.starters ?? []}>
                {(st, i) => (
                  <div class="starter-row">
                    <input class="input" value={st} maxLength={120} placeholder="Quiz me on what we covered this week" aria-label={`Starter ${i() + 1}`} onInput={(e) => setStarter(i(), e.currentTarget.value)} />
                    <button type="button" class="icon-btn sm" aria-label={`Remove starter ${i() + 1}`} onClick={() => setB("starters", (l) => (l ?? []).filter((_, j) => j !== i()))}>
                      <Icon name="x" size={14} />
                    </button>
                  </div>
                )}
              </For>
              <Show when={(b.starters ?? []).length < MAX_STARTERS}>
                <button type="button" class="btn btn-sm starter-add" onClick={() => setB("starters", (l) => [...(l ?? []), ""])}>
                  <Icon name="plus" size={14} /> Add a starter
                </button>
              </Show>
            </div>
          </BotFold>
          <BotFold section="tasks" title="Scheduled tasks" id="bot-tasks" reveal={revealDuties() || props.target === "bot-tasks"}
            answer={dutyCount() ? `${plural(dutyCount(), "task", "tasks")}${drafts().length ? ` · ${drafts().length} not scheduled yet` : ""}` : "None"}>
            <div class="bot-tasks" ref={dutiesEl}>
              <Show when={drafts().length}>
                <p class="muted small be-note">{botId() ? "These couldn't be added. Edit one to try again." : `Added when you create ${b.name.trim() || "the bot"}.`}</p>
                <BotTasks jobs={draftJobs()} onEdit={setDuty} local={{ onToggle: toggleDraft, onRemove: removeDraft }} errors={draftErrors()} />
              </Show>
              <Show when={duties().length}><BotTasks jobs={duties()} onEdit={setDuty} /></Show>
              <button type="button" class="btn btn-sm bot-task-add" onClick={newDuty}>
                <Icon name="plus" size={14} /> Add task
              </button>
            </div>
          </BotFold>
          <BotFold section="appearance" title="Appearance"
            answer="Avatar and colour" reveal={looks()}>
            <div class="field">
              <span class="field-label">Colour</span>
              <div class="swatches" role="radiogroup" aria-label="Bot colour">
                <For each={BOT_COLORS}>
                  {(c) => (
                    <button
                      type="button"
                      role="radio"
                      class="swatch"
                      aria-checked={b.color.toLowerCase() === c}
                      aria-label={c}
                      style={{ "--sw": c }}
                      onClick={() => setB("color", c)}
                    >
                      <Show when={b.color.toLowerCase() === c}>
                        <Icon name="check" size={14} stroke={2.4} />
                      </Show>
                    </button>
                  )}
                </For>
                <label class="swatch custom" title="Custom colour" classList={{ on: !BOT_COLORS.includes(b.color.toLowerCase()) }} style={{ "--sw": botColor(b.color) }}>
                  <input type="color" value={b.color} onInput={(e) => setB("color", e.currentTarget.value)} aria-label="Custom colour" />
                  <Icon name="plus" size={14} />
                </label>
              </div>
            </div>
            <div class="field be-avatar">
              <span class="field-label">Avatar</span>
              <AvatarPicker value={b.avatar} onChange={(v) => setB("avatar", v)} color={b.color} />
            </div>
          </BotFold>
          </Rest>

          <Show when={existing}>
            <section class="be-sec be-danger">
              <div class="setting-row">
                <div>
                  <div class="strong">Delete {existing!.name}</div>
                  <div class="muted small">Removes the bot and pauses its scheduled tasks. Past chats stay in your history.</div>
                </div>
                <button type="button" class="btn btn-danger" onClick={remove}>
                  <Icon name="trash" size={15} /> Delete
                </button>
              </div>
            </section>
          </Show>
          </div>
        </div>
        <footer class="form-foot">
          <div class="form-column">
            <Show when={error()}><div class="form-error" role="alert">{error()}</div></Show>
            <div class="be-actions form-foot-line">
              <button type="button" class="btn btn-ghost" disabled={busy()} onClick={leave}>{props.target && !props.fromProfile ? "Back" : "Cancel"}</button>
              <Show when={!existing && !b.id} fallback={
                <button type="button" class="btn btn-primary" disabled={busy()} onClick={() => save("close")}><Show when={busy()}><Spinner size={14} /></Show> Save</button>
              }>
                <button type="button" class="btn" disabled={busy()} onClick={() => save("stay")}>Create and edit</button>
                <button type="button" class="btn btn-primary" disabled={busy()} onClick={() => save("chat")}><Show when={busy()}><Spinner size={14} /></Show> Create and chat</button>
              </Show>
            </div>
          </div>
        </footer>
      </div>
    </Modal>
  );
}
