// A bot's scheduled tasks, in its form: a row each, with its name, when it runs and what is wrong with it. A press opens
// the task (JobEditor.tsx takes the form's place), the rest is in the same menu as in the sidebar.
import { For, Show } from "solid-js";
import type { Job } from "../../proto/Job";
import { jobMenuItems, jobOff, jobRunStatus } from "../../lib/jobActions";
import { describeSchedule } from "../../lib/schedule";
import { setBotEditor } from "../../lib/ui";
import { leaveForm } from "../../lib/unsaved";
import { openSession } from "../../lib/workspace";
import { Icon } from "../icons";
import { StateSign } from "../StateLine";
import { longPress, openMenu, type Anchor, type MenuItem } from "../primitives";

/** `local`: tasks the form still holds (their bot isn't saved, or they couldn't be added). `errors`: why, by id. */
export function BotTasks(props: {
  jobs: Job[];
  onEdit: (j: Job) => void;
  local?: { onToggle: (j: Job, enabled: boolean) => void; onRemove: (j: Job) => void };
  errors?: Record<string, string>;
}) {
  const items = (j: Job): MenuItem[] => props.local
    ? [
      { label: "Edit…", icon: "pencil", onSelect: () => props.onEdit({ ...j }) },
      { label: j.enabled ? "Pause it" : "Let it run", icon: j.enabled ? "pause" : "play", onSelect: () => props.local!.onToggle(j, !j.enabled) },
      { separator: true },
      { label: "Remove", icon: "trash", danger: true, onSelect: () => props.local!.onRemove(j) },
    ]
    : jobMenuItems(j, { edit: () => props.onEdit({ ...j }), open: (id) => leaveForm(() => { setBotEditor(null); openSession(id, { newPane: true }); }) });
  return (
    <ul class="bot-task-list">
      <For each={props.jobs}>
        {(j) => {
          const menu = (at: Anchor) => openMenu(at, items(j), "bottom-end");
          const failed = () => !props.local && ["error", "paused", "interrupted", "blocked"].includes(j.last_status ?? "");
          const more = () => props.errors?.[j.id] ? "" : !j.enabled ? jobOff(j) : props.local ? "" : jobRunStatus(j) || (failed() ? "Last run failed" : "");
          return (
            <li class="bot-task" data-job={j.id} {...longPress((x, y) => menu({ x, y }))} onContextMenu={(e) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }); }}>
              <button type="button" class="bot-task-main" aria-label={`Edit ${j.name}`} onClick={() => { if (!document.querySelector(".menu-pop")) props.onEdit({ ...j }); }}>
                <span class="bot-task-name">{j.name}</span>
                <span class="bot-task-when">
                  <Show when={props.errors?.[j.id] || (j.enabled && failed())}><StateSign of="stopped" /></Show>
                  <span>{describeSchedule(j.schedule)}<Show when={more()}> · {more()}</Show></span>
                </span>
                <Show when={props.errors?.[j.id]}><span class="field-wrong bot-task-error" role="alert">{props.errors![j.id]}</span></Show>
              </button>
              <button type="button" class="icon-btn bot-task-more" aria-label={`Options for ${j.name}`} aria-haspopup="menu" onClick={(e) => menu(e.currentTarget)}><Icon name="more" size={16} /></button>
            </li>
          );
        }}
      </For>
    </ul>
  );
}
