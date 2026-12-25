// Bot presentation helpers shared by the sidebar, tiles, transcript and editor
// (the editor's own presets are in bot/presets.ts).
import { For, Show } from "solid-js";
import type { Bot } from "../proto/Bot";
import type { SessionInfo } from "../proto/SessionInfo";
import { chatState } from "../lib/chatState";
import { allNeeds, botById, isBusy, state } from "../lib/store";
import { onDemand } from "../lib/onDemand";

/**
 * The portraits (their designs and the code that lays the tesserae) come on
 * demand: only people with bots ever see one. Not the avatars index: that
 * also brings the picker, which only the bot editor needs.
 */
export const portraits = onDemand(() => import("../avatars/portrait"));

const EMOJI_RE = /\p{Extended_Pictographic}/u;
export const isEmoji = (s: string) => EMOJI_RE.test(s);

const COLOR_RE = /^#[0-9a-f]{3,8}$/i;
/** A bot's colour, only if it is a plain hex colour (it ends up in CSS). */
export const botColor = (c: string | undefined | null, fallback = "#8a8a90") => (c && COLOR_RE.test(c) ? c : fallback);

/**
 * A bot's avatar: a mosaic portrait (`m:<id>`), or an emoji / short text on a
 * tile field in the bot's colour. Old single-letter avatars resolve to a
 * stable portrait.
 */
export function BotAvatar(props: { bot: Bot | undefined; size?: number; class?: string; title?: string; ring?: boolean }) {
  void portraits.load();
  const size = () => `${props.size ?? 24}px`;
  return (
    <Show
      when={portraits.get()}
      fallback={
        // Its place, in the bot's colour, for the moment the portraits take to arrive.
        <span
          class={"mav mav-wait " + (props.class ?? "")}
          style={{ display: "inline-block", width: size(), height: size(), "border-radius": "20%", background: botColor(props.bot?.color), opacity: 0.35, "flex-shrink": 0 }}
          aria-hidden="true"
          title={props.title}
        />
      }
    >
      {(m) => {
        const Portrait = m().MosaicAvatar;
        return (
          <Portrait
            avatar={m().resolveAvatar(props.bot?.avatar, props.bot?.id ?? "")}
            size={props.size ?? 24}
            color={props.bot?.color}
            ring={props.ring ?? false}
            class={(props.bot ? "" : "unknown ") + (props.class ?? "")}
            title={props.title}
            label={props.title ?? ""}
          />
        );
      }}
    </Show>
  );
}

/** Overlapping avatars (channel members). */
export function AvatarStack(props: { ids: string[]; size?: number; max?: number }) {
  const max = () => props.max ?? 3;
  const shown = () => props.ids.slice(0, max());
  return (
    <span class="av-stack" style={{ "--av": `${props.size ?? 20}px` }} aria-hidden="true">
      <For each={shown()}>{(id) => <BotAvatar bot={botById(id)} size={props.size ?? 20} />}</For>
      <Show when={props.ids.length > max()}>
        <span class="av-more">+{props.ids.length - max()}</span>
      </Show>
    </span>
  );
}

/** The chat a bot is doing something in right now. */
export function botBusy(id: string): string | undefined {
  for (const s of Object.values(state.sessions)) {
    const i = s.info;
    // A bot's memory review is the harness's work, not the bot's.
    if (!isBusy(i) || i.internal) continue;
    if (i.kind !== "channel" && i.bot_id === id) return i.id;
    if (i.kind === "channel" && i.members.includes(id)) {
      const author = s.streaming?.author;
      if (!author || author === id) return i.id;
    }
  }
}

/** What there is to know of a bot, in the words of the chat it is about: one that waits for the person, else one it works in. */
export const botState = (id: string) => chatState(allNeeds().find((i) => i.bot_id === id)?.id ?? botBusy(id));

/** "@nova ↔ @forge" for a private bot DM. */
export function dmLabel(info: SessionInfo): string {
  const m = info.members.map((id) => botById(id)).filter((b): b is Bot => !!b);
  if (m.length >= 2) return `@${m[0].handle} ↔ @${m[1].handle}`;
  if (m.length === 1) return `Your chats → @${m[0].handle}`;
  return info.title || "Private conversation";
}

export function sessionLabel(info: SessionInfo): string {
  if (info.kind === "channel" && info.bot_id) return dmLabel(info);
  if (info.kind === "channel") return info.title || "Untitled channel";
  return info.title || (info.bot_id ? `Chat with ${botById(info.bot_id)?.name ?? "bot"}` : "Untitled chat");
}

/** Fields newer servers may add (optional until then). */
export type BotX = Bot & {
  /** Conversation starters shown on a new chat with the bot. */
  starters?: string[];
};
/** The bot's own conversation starters, if it has any. */
export const botStarters = (b: Bot | undefined): string[] => ((b as BotX | undefined)?.starters ?? []).map((s) => s.trim()).filter(Boolean);
/** The notes the bot knows (ids). */
export const botKnowledge = (b: Bot | undefined): string[] => (Array.isArray(b?.knowledge) ? b!.knowledge : []);

