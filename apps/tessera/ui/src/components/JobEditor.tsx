// Make or change a scheduled task: what kind it is (a plain reminder, work for an agent, a command), what it does and
// when, in one column. What few need stands in one line, "More". How the last run went comes first. A bot's tasks are
// edited with the same form (bot/BotForm.tsx).
import { For, Show, batch, createEffect, createMemo, createResource, createSignal, on, onCleanup, untrack } from "solid-js";
import "../styles/settings.css";
import "../styles/ux-job.css";
import type { Bot } from "../proto/Bot";
import type { Job } from "../proto/Job";
import type { JobModelPreview } from "../proto/JobModelPreview";
import type { JobRun } from "../proto/JobRun";
import { confirmYolo, permissionInfo, permissionOptions } from "../lib/actions";
import { chatState } from "../lib/chatState";
import { serverPermission } from "../lib/freedom";
import { cleanJobChats, confirmRunJob, jobCost, jobEndReached, jobRunStatus, nextAt, nextWords, runSays, stopJobRun } from "../lib/jobActions";
import { focusTile } from "../lib/needs";
import { describeSchedule, leavesOut, planOf, scheduleWords, timeWords, validSchedule } from "../lib/schedule";
import { api, botById, call, modelLabel, providersTick, setState, startFolder, state } from "../lib/store";
import { clock } from "../lib/sharedClock";
import { shortLabel } from "../lib/thinking";
import { browseDir, confirmDialog, errorMessage, setBotEditor, setJobEditor, toast } from "../lib/ui";
import { holdUnsaved, leaveForm, withNewer } from "../lib/unsaved";
import { tildify } from "../lib/util";
import { openSession } from "../lib/workspace";
import { ago, when, whenIn } from "../lib/when";
import { BotAvatar } from "./bots";
import { Choose, ChooseModel, Field, More, showField, type ChooseOption } from "./form";
import { Segmented } from "./controls";
import { Icon, Spinner } from "./icons";
import { Toggle } from "./primitives";
import { StateLine, StateSign } from "./StateLine";
import { SchedulePicker } from "./SchedulePicker";

export function emptyJob(bot?: Bot): Job {
  return {
    id: "",
    name: "",
    schedule: bot ? "0 8 * * 1-5" : "0 9 * * *",
    prompt: "",
    cwd: bot?.cwd ?? startFolder() ?? "",
    enabled: true,
    permission: bot?.permission ?? "default",
    ...(bot ? { bot_id: bot.id } : {}),
  };
}

/** What a reminder goes by: its first line. */
const nameOf = (words: string) => words.trim().split("\n")[0].trim().slice(0, 80).trim();

/** A local date input's value for a time, and back (the end of that day). */
const dateValue = (ms?: number) => {
  if (!ms) return "";
  const d = new Date(ms - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
export const nextLocalMidnight = (v: string) => {
  const [y, m, d] = v.split("-").map(Number);
  return new Date(y, m - 1, d + 1, 0, 0, 0).getTime();
};

/** Why a run stopped, where that says more than how it went. */
const runWhy = (run: JobRun) => runSays(run.outcome).kind === "stopped" && !/^Stopped\b/.test(run.reason ?? "") ? run.reason : undefined;

/** What happened last, or what happens now, with why and what can be done about it. */
function LastRun(props: { job: Job; unsaved: boolean; onOpen: (id: string) => void }) {
  const j = () => props.job;
  const chat = () => chatState(j().last_session);
  const now = () => jobRunStatus(j()) ? (chat()?.kind !== "stopped" && chat()?.kind !== "done" && chat()) || { kind: "working" as const, words: runSays(j().last_status).words } : undefined;
  const says = () => runSays(j().last_status), ended = () => j().last_end ?? j().last_run!;
  // A check without a chat keeps its reason with the run itself.
  const [checked] = createResource(
    () => says().kind === "stopped" && !j().last_session && [j().id, j().last_run] as const,
    ([id]) => call<JobRun[]>({ method: "list_job_runs", params: { id } }).then((l) => l[0] && runWhy(l[0]), () => undefined),
  );
  const why = () => says().kind === "stopped" ? (chat()?.kind === "stopped" ? chat()!.words : checked()) : undefined;
  const line = () => (
    <Show when={now()} fallback={<>
      <StateSign of={says().kind} />
      <span class="form-run-words">
        <b>{says().words} {says().kind === "stopped" ? ago(ended()) : whenIn(ended(), true)}</b>
        <Show when={why()}>: {why()}</Show>
      </span>
    </>}>{(s) => <StateLine of={s()} />}</Show>
  );
  return (
    <div class="form-run" data-status={j().last_status}>
      <Show when={j().last_session && state.sessions[j().last_session!]} fallback={<span class="form-run-line">{line()}</span>}>
        <button type="button" class="form-run-line" aria-label="Open the last run" onClick={() => props.onOpen(j().last_session!)}>
          {line()}
          <Icon name="chevronRight" size={14} class="form-run-go" />
        </button>
      </Show>
      <Show when={now()} fallback={
        <Show when={!jobEndReached(j())}>
          <button type="button" class="btn" disabled={props.unsaved} title={props.unsaved ? "Save your changes first" : undefined} onClick={() => void confirmRunJob(j(), true)}>Run now</button>
        </Show>
      }>
        <Show when={j().last_session}><button type="button" class="btn" onClick={() => void stopJobRun(j())}>Stop</button></Show>
      </Show>
    </div>
  );
}

const FEW = 5;
/** The runs before, newest first: when, how it went and why. One press opens its chat. */
function Runs(props: { job: Job; onOpen: (id: string) => void }) {
  const [all, setAll] = createSignal(false);
  const [runs] = createResource(
    () => [props.job.id, props.job.last_run, props.job.last_status] as const,
    ([id]) => call<JobRun[]>({ method: "list_job_runs", params: { id } }).catch(() => null),
  );
  const list = () => runs.latest ?? [];
  return (
    <Field label="Recent runs" class="form-runs">
      <Show when={!runs.loading || runs.latest !== undefined} fallback={<p class="field-help">Loading…</p>}>
        <For each={all() ? list() : list().slice(0, FEW)} fallback={<p class="field-help">{runs.latest === null ? "The runs couldn’t be loaded." : "None yet."}</p>}>
          {(run) => {
            // (The same time as in the line on top.)
            const says = runSays(run.outcome), at = run.ended_at ?? run.started_at;
            const row = () => <>
              <StateSign of={says.kind} />
              <span class="form-run-words">{says.words}<Show when={runWhy(run)}>{(why) => <>: {why()}</>}</Show></span>
              <time dateTime={new Date(at).toISOString()}>{when(at, true)}</time>
            </>;
            return run.session_id && state.sessions[run.session_id]
              ? <button type="button" class="form-run-row" onClick={() => props.onOpen(run.session_id)}>{row()}</button>
              : <span class="form-run-row">{row()}</span>;
          }}
        </For>
        <Show when={(!all() && list().length > FEW) || (list().length >= 50 && state.server?.command_checks)}>
          <div class="form-runs-end">
            <Show when={!all() && list().length > FEW}><button type="button" class="link-btn" onClick={() => setAll(true)}>Show all {list().length}</button></Show>
            <Show when={list().length >= 50 && state.server?.command_checks}><button type="button" class="link-btn" onClick={() => void cleanJobChats(props.job)}>Remove older run chats…</button></Show>
          </div>
        </Show>
      </Show>
    </Field>
  );
}

type Ends = "never" | "date" | "runs" | "both";
const ENDS: ChooseOption<Ends>[] = [
  { value: "never", label: "Never" },
  { value: "date", label: "On a date" },
  { value: "runs", label: "After some runs" },
  { value: "both", label: "On a date or after some runs" },
];
type Missing = "name" | "prompt" | "command" | "when" | "ends";
type Kind = "reminder" | "ai" | "command";

/**
 * With `lockBot` it stays the bot's task (`bot`: one that isn't saved yet). With `onSubmit` the checked task goes there
 * instead of to the server (drafted before its bot exists; throw to show a problem in the form). `onDirty` reports
 * edits that aren't saved, `onCancel` is asked to leave, `onDone` told that it is saved.
 */
export function JobEditor(props: {
  job: Job;
  onDone: () => void;
  onCancel: () => void;
  lockBot?: boolean;
  onSubmit?: (job: Job) => void | Promise<void>;
  saveLabel?: string;
  bot?: Pick<Bot, "name" | "model" | "thinking">;
  error?: string;
  onDirty?: (dirty: boolean) => void;
}) {
  let form!: HTMLFormElement;
  const [j, setJ] = createSignal<Job>({ ...props.job });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(props.error ?? null);
  const [missing, setMissing] = createSignal<Missing | null>(null);
  const set = <K extends keyof Job>(k: K, v: Job[K]) => batch(() => { setError(null); setJ((x) => ({ ...x, [k]: v })); });
  const live = () => state.jobs.find((x) => x.id === props.job.id);
  /** Deleted on another device while it is open here: it isn't made again unless somebody says so. */
  const gone = () => !!props.job.id && !props.onSubmit && !live();
  const [initial, setInitial] = createSignal(JSON.stringify(props.job));
  const dirty = createMemo(() => JSON.stringify(j()) !== initial());
  holdUnsaved(dirty);
  createEffect(() => props.onDirty?.(dirty()));
  onCleanup(() => props.onDirty?.(false));
  // What was missing is said until it is there.
  const lacks = (what: Missing) => {
    const x = j(), c = x.check;
    if (what === "name") return named() && !x.name.trim();
    if (what === "prompt") return !c?.notify && !x.prompt.trim();
    if (what === "command") return !!c && !c.command.trim();
    if (what === "when") return !validSchedule(x.schedule) || past();
    return !once() && ((/date|both/.test(ends()) && !x.until) || (/runs|both/.test(ends()) && !x.max_runs));
  };
  const wrong = (what: Missing, says: string) => missing() === what && lacks(what) && says;

  const bot = () => (props.onSubmit ? props.bot : botById(j().bot_id)) ?? props.bot;
  const botGone = () => !!j().bot_id && !bot();
  const [more, setMore] = createSignal(botGone());

  // ── What it does ──
  const checks = () => !!state.server?.command_checks && !props.lockBot && !bot();
  const check = () => j().check;
  const kind = (): Kind => (j().reminder ? "reminder" : check() ? "command" : "ai");
  const kinds = () => ([
    { value: "reminder", label: "Reminder" }, { value: "ai", label: "AI task" }, { value: "command", label: "Command" },
  ] as { value: Kind; label: string }[]).filter((k) => k.value === kind() || k.value === "ai" || (k.value === "command" ? checks() : state.server?.job_reminders && !props.lockBot));
  let command = props.job.check;
  const setKind = (next: Kind) => {
    const x = j(), untouched = !props.job.id && !dirty();
    if (next === kind()) return;
    command = check() ?? command;
    batch(() => {
      setMissing(null);
      if (next === "command") return useCommand(command ?? { command: "" });
      set("check", undefined);
      set("reminder", next === "reminder" || undefined);
      if (next !== "reminder") return;
      // What was typed so far is what it says. No agent has a part in it.
      set("bot_id", undefined);
      if (!x.prompt.trim()) set("prompt", x.name);
      set("name", nameOf(j().prompt));
    });
    // The kind of a new task alone is nothing to lose.
    if (untouched) setInitial(JSON.stringify(j()));
  };
  // A reminder is called by its words, unless it was given another name.
  const named = () => !j().reminder || (!!props.job.reminder && props.job.name !== nameOf(props.job.prompt));
  const remind = (words: string) => batch(() => { if (!named()) set("name", nameOf(words)); set("prompt", words); });
  const patchCheck = (v: Partial<NonNullable<Job["check"]>>) => set("check", { command: "", ...check(), ...v });
  const notify = () => check()?.notify;
  // Offers one unmistakable command only, and still needs a person to save it.
  const suggestion = () => !check() && props.job.id && checks() ? /^Run `([^`\r\n]+)`[., ]+(?:and )?notify if it prints something\.?$/i.exec(j().prompt.trim())?.[1] : undefined;
  const useCommand = (c: { command: string }) => {
    batch(() => { set("reminder", undefined); set("check", { notify: true, only_when_changed: !!c.command || undefined, ...c }); });
    showField(form, "command");
  };

  // ── When ──
  const [custom, setCustom] = createSignal(!planOf(j().schedule));
  const once = () => planOf(j().schedule)?.on === "once";
  const asSaved = () => {
    const saved = live(), draft = j();
    return !!saved?.enabled && saved.schedule === draft.schedule && saved.until === draft.until;
  };
  // For a time that isn't saved yet the server says it: its rules, its clock. (An older one doesn't, and nothing is said.)
  const [planned, { refetch: planAgain }] = createResource(
    () => j().enabled && !asSaved() && validSchedule(j().schedule) && JSON.stringify([j().schedule.trim(), j().until ?? 0]),
    (key) => {
      const [schedule, until] = JSON.parse(key) as [string, number];
      // (0: its one time is over, by the server's clock.)
      return call<number | null>({ method: "next_job_run", params: { schedule, until } }).catch(() => (planOf(schedule)?.on === "once" ? 0 : undefined));
    },
  );
  // Left open until that time is over, the form says the one after it.
  // (Only as the clock moves: by a clock ahead of the server's every answer is over as it comes.)
  createEffect(on(clock, (t) => { if (planned.latest && planned.latest <= t) void planAgain(); }, { defer: true }));
  const next = () => (asSaved() ? live()!.next_run : planned.latest);
  const past = () => j().enabled && once() && next() === 0;
  const nextRun = () => {
    const at = next(), plan = planOf(j().schedule);
    if (at === null && validSchedule(j().schedule)) return "It ends before its next run";
    if (!at || !validSchedule(j().schedule)) return;
    const here = new Date(at), time = plan && "time" in plan && plan.time;
    // The times are the server's: said only where its clock isn't this device's.
    const other = time && time !== `${String(here.getHours()).padStart(2, "0")}:${String(here.getMinutes()).padStart(2, "0")}`;
    return `Next: ${nextAt(at)}${other ? ` (${timeWords(time)} on the server)` : ""}`;
  };
  // It ran as often as it should, and says so until it is given another time.
  const over = () => !j().enabled && live()?.ended;
  const whenWords = () => {
    const cost = j().reminder ? "" : jobCost(j()), plan = planOf(j().schedule);
    if (!validSchedule(j().schedule)) return "That isn’t a time I understand";
    return [
      custom() ? describeSchedule(j().schedule) : "",
      over() ? (once() ? "Done" : `Ended: ${live()!.ended}`) : !j().enabled ? "Runs only when you start it" : nextRun(),
      plan?.on === "month" ? leavesOut(plan.day) : "",
      check() || parseInt(cost) >= 24 ? cost : "",
    ].filter(Boolean).join(" · ");
  };
  const setWhen = (schedule: string) => batch(() => {
    set("schedule", schedule);
    // One that is done comes again with another date.
    if (planOf(props.job.schedule)?.on === "once" && props.job.ended) set("enabled", schedule !== props.job.schedule);
  });

  // ── Until when ──
  const [ends, setEnds] = createSignal<Ends>(j().until ? (j().max_runs ? "both" : "date") : j().max_runs ? "runs" : "never");
  const runCount = () => live()?.runs ?? j().runs ?? 0;
  const chooseEnds = (e: Ends) => batch(() => {
    setEnds(e);
    const month = new Date();
    month.setMonth(month.getMonth() + 1);
    set("until", /date|both/.test(e) ? j().until || nextLocalMidnight(dateValue(month.getTime())) : undefined);
    set("max_runs", /runs|both/.test(e) ? j().max_runs || runCount() + 10 : undefined);
  });

  // ── Which model answers ──
  // An omitted model is still Server default on the wire, even for a new task.
  const forServer = (job: Job): Job => state.server?.job_requests_v2 && !props.lockBot && !props.onSubmit && !job.id && !job.bot_id && !job.model && !job.reminder
    ? { ...job, model: { provider: "@", model: "utility" } } : job;
  const [preview] = createResource(
    () => state.server?.job_requests_v2 && !j().reminder && JSON.stringify([
      j().id, j().bot_id, j().model, j().thinking, !!check(), !!notify(),
      bot()?.model, bot()?.thinking, providersTick(),
    ]),
    () => {
      const job = forServer(untrack(j));
      const draft_bot = props.onSubmit ? { model: props.bot?.model, thinking: props.bot?.thinking } : undefined;
      return call<JobModelPreview | null>({ method: "preview_job", params: { job, draft_bot } }).catch(() => undefined);
    },
  );
  // (The words of before stay until the new ones are there.)
  const answers = () => preview.latest;
  const ownModel = () => (bot() ? `${bot()!.name}’s own model` : state.server?.job_requests_v2 ? "Default for this task" : "Server default");
  const modelWords = () => {
    if (!state.server?.job_requests_v2) return j().model ? modelLabel(j().model!) : ownModel();
    const a = answers();
    if (a === null) return "No model";
    if (!a) return preview.loading || botGone() ? "" : "Model unavailable";
    const label = a.options.find((o) => o.level === a.thinking)?.label;
    return `${a.name}${label ? ` · Thinking: ${shortLabel(label)}` : ""}`;
  };
  const plain = () => batch(() => { set("model", undefined); set("thinking", undefined); });

  const permission = () => permissionInfo(serverPermission(j().permission));
  const chooser = createMemo<ChooseOption<string>[]>(() => [{ value: "", label: "Tessera", description: "No bot" }, ...state.bots.map((b) => ({ value: b.id, label: b.name, description: b.role || undefined }))]);
  const folder = () => tildify(j().cwd.trim(), state.server?.home);
  // Who answers, and what else isn't as usual.
  const summary = () => [
    ...(j().reminder ? [] : [
      !props.bot && bot()?.name,
      notify() ? "" : answers() === null ? "No model" : answers()?.name ?? (state.server?.job_requests_v2 ? "" : modelWords()),
      folder() !== "~" && folder(),
      !notify() && j().permission !== "default" && permission().label,
    ]),
    j().until && `until ${whenIn(j().until! - 1)}`,
    j().max_runs && `${j().max_runs} ${j().max_runs === 1 ? "run" : "runs"} at most`,
  ].filter(Boolean).join(" · ");

  const openRun = (id: string) => {
    leaveForm(() => {
      const pane = openSession(id, { newPane: true });
      if (chatState(id)?.kind === "needs") focusTile(pane);
      setBotEditor(null);
      setJobEditor(null);
    });
  };

  const save = async (e: Event) => {
    e.preventDefault();
    if (busy()) return;
    setError(null);
    const job = withNewer(j(), JSON.parse(initial()) as Job, live()), again = gone();
    if (live()?.last_status === "checking") return setError("Wait for this command check to finish before saving changes.");
    const first = (["name", "command", "prompt", "when", "ends"] as const).find(lacks);
    setMissing(first ?? null);
    if (first) {
      if (first === "ends") setMore(true);
      return showField(form, first);
    }
    if (check() && !checks()) return setError("Command checks need a supported server and cannot run as a bot.");
    setBusy(true);
    try {
      const clean: Job = { ...job, name: job.name.trim(), schedule: job.schedule.trim() };
      if (!clean.bot_id) delete clean.bot_id;
      if (props.job.reminder && !clean.reminder) clean.reminder = false;
      if (props.job.check && !clean.check) clean.check = { command: "" };
      if (checks() && check() && !(await confirmDialog({
        title: "Run this command on a schedule?", body: `${jobCost(clean)}. This runs on the server in ${clean.cwd}. Only save commands and scripts you trust.\n\n${check()!.command}`,
        confirmLabel: "Save command",
      }))) return;
      if (once()) { delete clean.until; delete clean.max_runs; }
      // A limit taken away is sent as 0 (left out, the server keeps it).
      if (!clean.until && props.job.until) clean.until = 0;
      if (!clean.max_runs && props.job.max_runs) clean.max_runs = 0;
      if (props.onSubmit) await props.onSubmit(clean);
      else {
        const saved = await api.saveJob({ ...forServer(clean), ...(again ? { id: "" } : {}) }), next = nextWords(saved);
        const comes = once() && saved.next_run ? nextAt(saved.next_run) : `${scheduleWords(saved.schedule)}${next && `, next ${next}`}`;
        toast({ level: "success", message: `Saved${bot() ? ` for ${bot()!.name}` : ""}: ${saved.enabled ? comes : "paused"}`, timeout: 4000 });
      }
      props.onDone();
    } catch (err) {
      // Deleted meanwhile, and this device hadn't heard of it: now its form says so.
      if (!again && (err as { code?: string }).code === "not_found") setState("jobs", (l) => l.filter((x) => x.id !== props.job.id));
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="form job-editor-form" ref={form} onSubmit={save} noValidate>
      <div class="form-body" tabIndex={-1}>
        <div class="form-column">
          <Show when={live()?.last_run ? live() : undefined}>{(job) => <LastRun job={job()} unsaved={dirty()} onOpen={openRun} />}</Show>
          <Show when={botGone()}><p class="form-note" role="status"><StateSign of="needs" /> Its bot is gone. Choose who runs it under More.</p></Show>
          <Show when={kinds().length > 1}><Segmented class="form-kind" label="What kind" value={kind()} options={kinds()} onChange={setKind} /></Show>
          <Show when={named()}>
            <Field label="Name" name="name" wrong={wrong("name", "Give it a name.")}>
              <input class="input" aria-label="Name" value={j().name} onInput={(e) => set("name", e.currentTarget.value)} placeholder={props.lockBot ? "Morning briefing" : "Weather for the garden"} autocomplete="off" />
            </Field>
          </Show>
          <Show when={j().reminder}>
            <Field label="Remind me to" name="prompt" wrong={wrong("prompt", "Say what to remind you of.")}>
              <textarea class="input" aria-label="Remind me to" rows={2} value={j().prompt} onInput={(e) => remind(e.currentTarget.value)} placeholder="Water the plants" />
            </Field>
          </Show>
          <Show when={check()}>
            <Field label="Command on this server" name="command" wrong={wrong("command", "Enter the command to run.")}>
              <textarea class="input mono" aria-label="Command on this server" rows={3} value={check()!.command} onInput={(e) => patchCheck({ command: e.currentTarget.value })} spellcheck={false} autocapitalize="off" />
              <span class="field-help">It can’t use saved passwords or your other computers.</span>
            </Field>
            <Field label="When it prints something">
              <Choose label="When it prints something" value={notify() ? "notify" : "prompt"} onChange={(v) => patchCheck({ notify: v === "notify" })}
                options={[{ value: "notify", label: "Send me a notification", description: "Its first line is the title" }, { value: "prompt", label: "Start a chat with it" }]} />
            </Field>
          </Show>
          <Show when={!notify() && !j().reminder}>
            <Field label={check() ? "What should the chat do with it?" : "What should it do?"} name="prompt" wrong={wrong("prompt", "Say what it should do.")}>
              <textarea class="input" aria-label="What should it do?" rows={4} value={j().prompt} onInput={(e) => set("prompt", e.currentTarget.value)}
                placeholder={props.lockBot ? "Brief me on today’s calendar, anything urgent in my inbox and the news I follow." : "Look up tomorrow’s weather and tell me if the tomatoes need cover."} />
              <Show when={suggestion()}>
                {(command) => <span class="field-help">This task can check without a model. <button type="button" class="link-btn" onClick={() => useCommand({ command: command() })}>Review command</button></span>}
              </Show>
            </Field>
          </Show>
          <Field label="When" id="task-schedule" name="when" wrong={wrong("when", past() ? "That time has passed. Choose a later one." : "That isn’t a time I understand")} side={
            <label class="inline-toggle job-enabled">
              <span>{j().enabled ? "On" : over() ? "Done" : "Paused"}</span>
              <Toggle label="Runs on schedule" checked={j().enabled} onChange={(enabled) => set("enabled", enabled)} disabled={live()?.last_status === "checking"} />
            </label>
          }>
            <SchedulePicker value={j().schedule} onChange={setWhen} onCustom={setCustom} />
            <Show when={!(missing() === "when" && lacks("when"))}><span class="field-help job-next-runs">{whenWords()}</span></Show>
          </Field>
          <Show when={!j().reminder || !once() || live()?.last_run}><More summary={summary()} open={more()} onToggle={setMore}>
            <Show when={kind() === "ai" && !props.lockBot && (state.bots.length || j().bot_id)}>
              <Field label="Run as" id="task-run-as">
                <Choose label={`Run as: ${bot()?.name ?? (botGone() ? "a bot that is gone" : "Tessera")}`} value={j().bot_id ?? ""} options={chooser()} onChange={(v) => {
                  if (botGone()) set("enabled", true); // (It stood still only for want of one.)
                  set("bot_id", v || undefined);
                }}>
                  <Show when={botById(j().bot_id)} fallback={botGone() ? "A bot that is gone" : "Tessera"}>{(b) => <><BotAvatar bot={b()} size={18} /> {b().name}</>}</Show>
                </Choose>
              </Field>
            </Show>
            <Show when={!notify() && !j().reminder}>
              <Field label="Model">
                <ChooseModel label="Model" words={modelWords()} known={!!state.server?.job_requests_v2} note={!j().model && !j().thinking && state.server?.job_requests_v2 ? "Default" : undefined}
                  model={j().model && j().model!.provider !== "@" ? j().model! : null}
                  first={[
                    { label: ownModel(), chosen: !j().model, onSelect: plain },
                    ...(state.server?.job_requests_v2 && (props.job.id || j().bot_id || props.lockBot) ? [{ label: "The small model", chosen: j().model?.provider === "@", onSelect: () => set("model", { provider: "@", model: "utility" }) }] : []),
                  ]}
                  thinking={answers() ? { level: answers()!.thinking, options: answers()!.options } : undefined}
                  onModel={(m) => set("model", m)} onThinking={(level) => set("thinking", level)} />
              </Field>
            </Show>
            <Show when={!j().reminder}>
              <Field label="Folder">
                <div class="form-folder">
                  <input class="input mono" aria-label="Folder" value={j().cwd} placeholder={startFolder() ?? "~"} onInput={(e) => set("cwd", e.currentTarget.value)} spellcheck={false} autocapitalize="off" />
                  <button type="button" class="icon-btn" aria-label="Choose a folder" data-tip="Choose a folder" onClick={async () => {
                    const p = await browseDir(j().cwd || startFolder() || "/", "The task’s folder");
                    if (p) set("cwd", p);
                  }}><Icon name="folder" size={16} /></button>
                </div>
              </Field>
            </Show>
            <Show when={!notify() && !j().reminder}>
              <Field label="When should it ask you?" id="task-freedom">
                <Choose label="When should it ask you?" value={j().permission} onChange={async (v) => { if (await confirmYolo(v, "this task")) set("permission", v); }}
                  options={permissionOptions().map((o) => ({ ...o, description: permissionInfo(o.value).short }))}>
                  <Icon name={permissionInfo(j().permission).icon} size={15} /> {permissionInfo(j().permission).label}
                </Choose>
                <Show when={serverPermission(j().permission) !== j().permission}><span class="field-help">This server limits {permissionInfo(j().permission).label} to {permission().label}.</span></Show>
              </Field>
            </Show>
            <Show when={!once()}>
              <Field label="Ends" id="task-limits" name="ends" wrong={wrong("ends", "Say when it ends, or choose Never.")}>
                <div class="form-line">
                  <Choose label="Ends" value={ends()} options={ENDS.filter((o) => o.value !== "both" || ends() === "both")} onChange={chooseEnds} />
                  <Show when={/date|both/.test(ends())}>
                    <input class="input form-date" type="date" aria-label="Last day" value={dateValue(j().until)} onInput={(e) => set("until", e.currentTarget.value ? nextLocalMidnight(e.currentTarget.value) : undefined)} />
                  </Show>
                  <Show when={/runs|both/.test(ends())}>
                    <label class="when-at">
                      <input class="input form-count" type="number" min="1" inputmode="numeric" aria-label="At most this many runs" value={j().max_runs ?? ""} onInput={(e) => {
                        const n = Math.floor(Number(e.currentTarget.value));
                        set("max_runs", n > 0 ? n : undefined);
                      }} />
                      <span>{runCount() ? `runs, ${runCount()} so far` : "runs"}</span>
                    </label>
                  </Show>
                </div>
              </Field>
            </Show>
            <Show when={check()}>
              <label class="form-switch">
                <span>Only when what it prints changes</span>
                <Toggle checked={!!check()?.only_when_changed} label="Only when what it prints changes" onChange={(v) => patchCheck({ only_when_changed: v })} />
              </label>
            </Show>
            <Show when={notify()}>
              <Field label="Urgent when it matches (a regular expression)">
                <input class="input mono" aria-label="Urgent when it matches" value={check()?.urgent_pattern ?? ""} onInput={(e) => patchCheck({ urgent_pattern: e.currentTarget.value || undefined })} placeholder="^Urgent" spellcheck={false} autocapitalize="off" />
              </Field>
            </Show>
            <Show when={live()?.last_run ? live() : undefined}>{(job) => <Runs job={job()} onOpen={openRun} />}</Show>
          </More></Show>
        </div>
      </div>
      <footer class="form-foot">
        <div class="form-column">
          <Show when={error()}><div class="form-error" role="alert">{error()}</div></Show>
          <Show when={gone()}><p class="form-note" role="status"><StateSign of="needs" /> This task was deleted.</p></Show>
          <div class="form-foot-line">
            <button type="button" class="btn btn-ghost" onClick={props.onCancel}>Cancel</button>
            <button type="submit" class="btn btn-primary" disabled={busy() || live()?.last_status === "checking"}>
              <Show when={busy()}><Spinner size={14} /></Show>
              {props.saveLabel ?? (gone() ? "Save as a new task" : "Save")}
            </button>
          </div>
        </div>
      </footer>
    </form>
  );
}
