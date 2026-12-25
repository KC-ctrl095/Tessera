// What the app shell needs to know about a chat's helpers (subagents), without
// their cards: the cards, the live bar and the reports (Subagents.tsx) load the
// first time a chat has helpers.
import { Show, createEffect } from "solid-js";
import type { SessionInfo } from "../../proto/SessionInfo";
import { isBusy, state, type SessionState } from "../../lib/store";
import { onDemand } from "../../lib/onDemand";
import { toolPresentation } from "../../lib/tools";
import { plural } from "../../lib/util";
import type { BotReply, UserEntry } from "../../lib/transcript";
import { Icon } from "../icons";
import type { ToolView } from "./ToolCard";

/**
 * Subagent sessions of `parent` (they reach us through `session_updated`).
 * The harness's own helpers (the memory review) are not subagents the user
 * started: they are never listed.
 */
export function childSessions(parentId: string): SessionInfo[] {
  return Object.values(state.sessions)
    .map((s) => s.info)
    .filter((i) => i.parent_id === parentId && i.kind === "subagent" && !i.internal)
    .sort((a, b) => a.created_at - b.created_at);
}

/** Bots working on something this chat handed them in the background (`message_bot`; `working_for`). */
export function botsWorkingFor(parentId: string): SessionInfo[] {
  return Object.values(state.sessions)
    .map((s) => s.info)
    .filter((i) => i.working_for?.session_id === parentId && !i.archived && isBusy(i))
    .sort((a, b) => (a.working_for?.since ?? 0) - (b.working_for?.since ?? 0));
}

/** `details` of a `message_bot` call that handed the work over in the background. */
export function handoffOf(details: unknown): { bot: string; sessionId: string } | null {
  const d = details as { bot?: unknown; session_id?: unknown; background?: unknown } | undefined;
  return d && d.background === true && typeof d.session_id === "string" && typeof d.bot === "string" ? { bot: d.bot, sessionId: d.session_id } : null;
}

/** The harness is reviewing this chat for memory right now (an internal helper is at work). */
export const reviewingMemory = (parentId: string): boolean =>
  Object.values(state.sessions).some((s) => s.info.internal && s.info.parent_id === parentId && isBusy(s.info));

/** Only start calls can claim children; agents list/message/apply must not repeat their cards. */
export function isHelperStart(name: string, args: unknown): boolean {
  return toolPresentation(name, args).kind === "agent" || /^(agent|subagent)$/i.test(name);
}

/** The harness is reviewing this chat for memory: one barely-there line above the composer. */
export function MemoryReview(props: { session: SessionState }) {
  return (
    <Show when={!isBusy(props.session.info) && reviewingMemory(props.session.info.id)}>
      <div class="memory-review" role="status">
        <Icon name="bookmark" size={12} />
        <span>Looking for things to remember…</span>
      </div>
    </Show>
  );
}

/** The cards, bar and reports themselves. */
export const subagentParts = onDemand(() => import("./Subagents"));

export const hasHelpersOrBotsAtWork = (parentId: string) =>
  childSessions(parentId).some((i) => !i.archived && isBusy(i)) || botsWorkingFor(parentId).length > 0;

/** What runs for this chat beside its own turn: its helpers, the bots at work for it, its commands in the background. */
export const otherWork = (chat: SessionInfo) => [
  plural(childSessions(chat.id).filter((i) => !i.archived && isBusy(i)).length, "helper", "helpers"),
  plural(botsWorkingFor(chat.id).length, "bot", "bots"),
  plural(chat.commands?.length || chat.background_jobs || 0, "command", "commands"),
].filter((n) => !n.startsWith("0"));
/** "3 helpers and 2 commands". */
export const listed = (all: string[]) => new Intl.ListFormat("en-GB").format(all);
/** All that runs for it, as what ends it says: "Stop agent, 3 helpers and 2 commands". */
export const stopWords = (chat: SessionInfo) => `Stop ${listed([...(isBusy(chat) ? ["agent"] : []), ...otherWork(chat)])}`.trim();

/** The helpers at work, pinned under the header: loaded once this chat has any. */
export function SubagentBarSlot(props: { session: SessionState }) {
  const has = () => hasHelpersOrBotsAtWork(props.session.info.id);
  createEffect(() => {
    if (has()) void subagentParts.load();
  });
  return (
    <Show when={has() && subagentParts.get()}>
      {(m) => {
        const Bar = m().SubagentBar;
        return <Bar session={props.session} />;
      }}
    </Show>
  );
}

/** Live cards for the helpers an `agent` call started. */
export function SubagentCardsSlot(props: { session: SessionState; view: ToolView; ts?: number; onSummary: (text: string) => void }) {
  void subagentParts.load();
  return (
    <Show when={subagentParts.get()}>
      {(m) => {
        const Cards = m().SubagentCards;
        return <Cards session={props.session} view={props.view} ts={props.ts} onSummary={props.onSummary} />;
      }}
    </Show>
  );
}

/** Reports of helpers in the transcript. */
export function ReportsSlot(props: { items: { entry: UserEntry; childId: string }[] }) {
  void subagentParts.load();
  return (
    <Show when={subagentParts.get()} fallback={<section class="report" />}>
      {(m) => {
        const Rows = m().Reports;
        return <Rows items={props.items} />;
      }}
    </Show>
  );
}

/** A `message_bot` hand-off: the bot at work on it (Stop, Open), or what came of it. */
export function BotHandoffSlot(props: { session: SessionState; view: ToolView }) {
  void subagentParts.load();
  return (
    <Show when={subagentParts.get()}>
      {(m) => {
        const Card = m().BotHandoffCard;
        return <Card session={props.session} view={props.view} />;
      }}
    </Show>
  );
}

/** A bot's reply to a hand-off, delivered into the chat. */
export function BotReplySlot(props: { entry: UserEntry; author: string; reply: BotReply }) {
  void subagentParts.load();
  return (
    <Show when={subagentParts.get()} fallback={<section class="report" />}>
      {(m) => {
        const Card = m().BotReplyCard;
        return <Card entry={props.entry} author={props.author} reply={props.reply} />;
      }}
    </Show>
  );
}
