// Settings → Memory & skills → Saved skills: steps an assistant saved and uses again when they fit.
import { For, Show, createMemo, createResource, createSignal, type Resource } from "solid-js";
import type { SkillInfo } from "../../proto/SkillInfo";
import { api } from "../../lib/store";
import { confirmDialog, errorMessage, toast, toastError } from "../../lib/ui";
import { plural } from "../../lib/util";
import { whenIn } from "../../lib/when";
import { Icon, Spinner } from "../icons";
import { Markdown } from "../chat/Markdown";
import { LoadingBlock, Row, Unfold } from "./kit";

const SKILL_GROUPS = [
  { source: "user", title: "Saved on this server" },
  { source: "project", title: "Project folder" },
  { source: "extra", title: "Other folders" },
];

/** The list belongs to the page around it, which says how many there are (MemoryTab). */
export function SkillsTab(props: { skills: Resource<SkillInfo[]>; onRemoved: (name: string) => void; onReread: () => void }) {
  const [busy, setBusy] = createSignal<string | null>(null);
  const groups = createMemo(() => {
    const all = props.skills() ?? [];
    const known = SKILL_GROUPS.map((g) => g.source);
    const rest = all.some((s) => !known.includes(s.source)) ? [{ source: "unknown", title: "Elsewhere" }] : [];
    return [...SKILL_GROUPS, ...rest]
      .map((g) => ({ ...g, items: all.filter((s) => g.source === "unknown" ? !known.includes(s.source) : s.source === g.source) }))
      .filter((g) => g.items.length);
  });

  const remove = async (s: SkillInfo) => {
    if (busy()) return;
    const ok = await confirmDialog({
      title: `Remove “${s.name}”?`,
      body: `${s.source === "extra" ? "This deletes the skill’s folder from the server, including for any other app using that folder." : "This deletes the skill’s folder from the server."} It can’t be undone. Open chats may still list it until their instructions refresh.`,
      confirmLabel: "Remove skill",
      danger: true,
    });
    if (!ok) return;
    setBusy(s.name);
    try {
      await api.deleteSkill(s.name);
      props.onRemoved(s.name);
      toast({ level: "success", message: `Removed ${s.name}`, timeout: 2000 });
    } catch (e) {
      toastError(e, "Could not remove the skill");
      // Show what is really there (it may have gone already).
      props.onReread();
    } finally {
      setBusy(null);
    }
  };

  return (
    <Show when={props.skills()} fallback={<LoadingBlock error={props.skills.error} />}>
      <div class="ux-know-skills">
        <Show when={props.skills()!.length} fallback={<p class="setting-help skill-none">None yet. An assistant saves steps here that it can use again.</p>}>
          <For each={groups()}>
            {(g) => (
              <section class="skill-group" aria-label={g.title}>
                <Show when={groups().length > 1}>
                  <div class="skill-group-head">
                    <h3>{g.title}</h3>
                    <span class="muted small">{plural(g.items.length, "skill", "skills")}</span>
                  </div>
                </Show>
                <ul class="skill-list">
                  <For each={g.items}>
                    {(s) => (
                      <li class="skill" data-skill={s.name}>
                        <Row title={s.name} help={<span class="skill-desc">{s.description}</span>}
                          details={<SkillText skill={s} busy={!!busy()} removing={busy() === s.name} onRemove={() => remove(s)} />} />
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            )}
          </For>
        </Show>
      </div>
    </Show>
  );
}

/** Its steps as they read; the file itself one step deeper. */
function SkillText(props: { skill: SkillInfo; busy: boolean; removing: boolean; onRemove: () => void }) {
  const [text] = createResource(() => api.readSkill(props.skill.name));
  const [file, setFile] = createSignal(false);
  /** Without the lines at the top that only the program reads, and without the name a second time. */
  const steps = () => (text() ?? "").replace(/^---\n[\s\S]*?\n---\n/, "").trim().replace(/^# (.+)\n?/, (line, title: string) => (title.trim() === props.skill.name ? "" : line)).trim();
  return (
    <Show when={!text.loading} fallback={<LoadingBlock />}>
      <Show when={!text.error} fallback={<p class="ux-know-error" role="alert">Couldn't read it: {errorMessage(text.error)}</p>}>
        <Show when={file()} fallback={<Markdown class="skill-steps" text={steps()} />}>
          <pre class="skill-body mono">{text()}</pre>
        </Show>
      </Show>
      <div class="skill-foot">
        <Show when={props.skill.updated_at}><span class="skill-where">Changed {whenIn(props.skill.updated_at)}</span></Show>
        <button type="button" class="btn btn-ghost skill-file" aria-expanded={file()} onClick={() => setFile(!file())}>View file<Unfold /></button>
        <button type="button" class="btn btn-danger" aria-label={`Remove ${props.skill.name}`} disabled={props.busy} onClick={props.onRemove}>
          <Show when={props.removing} fallback={<Icon name="trash" size={15} />}><Spinner size={14} /></Show>Remove
        </button>
      </div>
    </Show>
  );
}
