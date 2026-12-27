import { For, Index, Show, createMemo, createSignal, getOwner, onCleanup, onMount, useContext, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { unwrap } from "solid-js/store";
import { VisualPlacement } from "../../lib/visuals";
import type { ContentPart } from "../../proto/ContentPart";
import type { NoticeLevel } from "../../proto/NoticeLevel";
import type { LearnedItem } from "../../proto/LearnedItem";
import { aloneShape, ownImages, parseAttachedFile, setsGoal, toldSize, typedText } from "../../lib/images";
import { END, inWords, type Mark, type Words } from "../../lib/marks";
import { onDemand } from "../../lib/onDemand";
import { keepUp, today } from "../../lib/saved";
import { botById, modelLabel, plainText, state, type AssistantEntry, type SessionState } from "../../lib/store";
import { WOKE, goalNote, parseBotReply, turnText, type CompactionEntry, type UserEntry } from "../../lib/transcript";
import { BotReplySlot } from "./SubagentGate";
import { toastError } from "../../lib/ui";
import { copyText, fmtTokens, touchUi, truncate } from "../../lib/util";
import { openSession } from "../../lib/workspace";
import { BotAvatar, botColor } from "../bots";
import { Icon, Tessellate, type IconName } from "../icons";
import { CopyButton, longPress, type Anchor, type MenuItem } from "../primitives";
import { filePart, fileSlot } from "./FileSlot";
import { Markdown } from "./Markdown";
import { claudeLimitText } from "../../lib/claude-limit";
import { failure } from "../../lib/turnState";
import { when, whenIn } from "../../lib/when";

/** What a message and a file in it offer beyond copying. Here before it is asked for (App.tsx), so that the first press does it at once. */
export const menuPart = onDemand(() => import("./MessageMenu"));

/** Code in a message of mine, between three backticks or, within a line, one: drawn as in the answers. Nothing else I type is Markdown. */
const CODE = /(^|\n)```([^`\n]*)\n([\s\S]*?)\n?```[ \t]*(?=\n|$)|(?<![\w`])`([^`\n]+)`(?![\w`])/g;

// What could be too long is measured before it is painted, a page of messages at once: a write between two reads would
// lay the page out again for each of them.
let asks: [() => boolean, (long: boolean) => void][] = [];
const askLong = (is: () => boolean, set: (long: boolean) => void) => {
  if (asks.push([is, set]) === 1) queueMicrotask(() => {
    const long = asks.map(([is]) => is());
    asks.splice(0).forEach(([, set], i) => set(long[i]));
  });
};

/** Where a mark stands while the code in the words is looked for (no text holds this one). */
const HOLE = "\uFDD0";

/** What I typed, as I typed it, with its names and marks: a long one shows its first ten lines. */
function OwnText(props: { words: Words; held: boolean; content: readonly ContentPart[]; session?: SessionState }) {
  let el!: HTMLDivElement;
  const text = () => props.words.map((w) => (typeof w === "string" ? w : HOLE)).join("");
  const parts = createMemo(() => {
    const out: { words: Words; code?: boolean; block?: string }[] = [], t = text();
    const marks = props.words.filter((w) => typeof w !== "string");
    const back = (s: string): Words => s.split(HOLE).flatMap((w, i) => (i ? [marks.shift() ?? "", w] : [w]));
    const plain = (s: string) => back(s).map((w) => (typeof w === "string" ? w : w.var ? `$${w.var}` : "•••")).join("");
    let at = 0, block = false;
    for (const m of [...t.matchAll(CODE), null]) {
      const next = !!m && m[4] === undefined;
      let words = t.slice(at, m?.index);
      // The room around a block takes the place of the empty lines there.
      if (block) words = words.replace(/^\n+/, "");
      if (next) words = words.replace(/\n+$/, "");
      out.push({ words: back(words) });
      if (!m) break;
      at = m.index + m[0].length;
      block = next;
      // (A mark on its own is none of the code. In a block its name stands, as the agent reads it.)
      out.push(next ? { words: [], block: plain(`\`\`\`${m[2]}\n${m[3]}\n\`\`\``) }
        : { words: back(m[4]), code: m[4] !== HOLE });
    }
    return out;
  });
  const could = text().length > 380 || text().split("\n").length > 14;
  const [long, setLong] = createSignal(could);
  const [all, setAll] = createSignal(false);
  if (could) onMount(() => {
    const ask = () => askLong(() => el.scrollHeight > 14.5 * parseFloat(getComputedStyle(el).lineHeight), setLong);
    ask();
    const seen = new ResizeObserver(() => requestAnimationFrame(ask));
    seen.observe(el);
    onCleanup(() => seen.disconnect());
  });
  return (
    <>
      <div ref={el} class="bubble-text" classList={{ held: props.held, cut: long() && !all() }}>
        <Index each={parts()}>{(p, i) => {
          const said = () => <Said words={p().words} content={props.content} session={props.session} />;
          /** Nothing stands between a block and the message's edge there. (CSS doesn't see text that has no element.) */
          const edge = (at: number, end: number, name: string) => (at === end && !parts()[at]?.words.some(Boolean) ? name : "");
          return (
            <Show when={p().block === undefined} fallback={<Markdown class={`md-answer${edge(i - 1, 0, " at-top")}${edge(i + 1, parts().length - 1, " at-foot")}`} text={p().block!} />}>
              <Show when={p().code} fallback={said()}><code>{said()}</code></Show>
            </Show>
          );
        }}</Index>
      </div>
      <Show when={long()}>
        <button type="button" class="bubble-all" aria-expanded={all()} onClick={() => setAll(!all())}>{all() ? "Show less" : "Show all"}</button>
      </Show>
    </>
  );
}

const namedPart = onDemand(() => import("./Named"));
/** My words, with the names in them that came with what they are for. */
function named(text: string, content: readonly ContentPart[]): JSX.Element {
  if (!content.some((p) => p.type === "text" && p.text.startsWith("[Attached by name]"))) return text;
  void namedPart.load();
  return namedPart.get()?.Named({ text, content }) ?? text;
}

/** What the person typed, with a mark where a password stood: what it is and where it went. Pressed, it says what the agent has instead
 * (`line`: not in one line that is cut short, a card's). */
export function Said(props: { words: Words; content?: readonly ContentPart[]; session?: SessionState; line?: boolean }) {
  const drawn = (m: () => Mark) => <><Icon name="lock" size={11} />{m().what}<span classList={{ soon: !m().how }}>{END[m().how ?? m().soon ?? "ask"]}</span></>;
  return (
    <Index each={props.words}>
      {(w) => (
        <Show when={typeof w() === "object" && (w() as Mark)} fallback={named(w() as string, props.content ?? [])}>
          {(mark) => {
            const m = createMemo(() => today(mark()));
            keepUp();
            return props.line ? <span class="secret-mark">{drawn(m)}</span> : (
              <button type="button" class="secret-mark" aria-disabled={!m().var} aria-haspopup={m().var ? "menu" : undefined} tabIndex={m().var ? 0 : -1}
                onClick={(e) => { const at = e.currentTarget, it = m(); if (it.var) void menuPart.load().then((p) => p?.secretMenu(at, it, props.session)); }}>
                {drawn(m)}
              </button>
            );
          }}
        </Show>
      )}
    </Index>
  );
}

/** What I sent, once the part that draws it is here; until then as well as it goes without. */
function sent(plain: () => JSX.Element, draw: (part: NonNullable<ReturnType<typeof filePart.get>>) => JSX.Element) {
  void filePart.load();
  return <Show when={filePart.get()} fallback={plain()}>{(part) => draw(part())}</Show>;
}

export function UserMessage(props: {
  content: ContentPart[]; ts?: number; seq?: number; session?: SessionState; paneId?: string;
  /** What stands for a password that was taken out of it, by its name in the words. */
  mark?: (name: string) => Mark | undefined;
  /** The words as they are shown while the server has not looked at them (Unread.tsx); null until that can be told. */
  words?: Words | null;
  /** It waits for the network. */
  waits?: boolean;
  /** Where it is on its way: sent, read by the agent, or why not. */
  state?: JSX.Element;
  /** What else can be done with it (not read yet: change it, take it back). */
  extra?: { label: string; icon: IconName; onSelect: () => void }[];
}) {
  /** What the user typed, without the file notes the server appended. */
  const typed = () => typedText(props.content, "");
  const files = () =>
    props.content.flatMap((p) => {
      if (p.type !== "text") return [];
      const f = parseAttachedFile(p.text);
      return f ? [f] : [];
    });
  const text = typed;
  const words = createMemo(() => props.words ?? inWords(text(), props.mark));
  const images = createMemo(() => ownImages(props.content));
  const attached = () => images().length + files().length;
  const menu = (at: Anchor, first?: MenuItem[]) => void menuPart.load().then((m) => m?.messageMenu(at, props.session, props.seq, props.paneId ?? null, first));
  // Touch: no hover, so a long press on the message offers the same actions.
  const press = longPress((x, y) => menu({ x, y }, [{ label: "Copy message", icon: "copy", onSelect: () => void copyText(text()) }, ...(props.extra ?? [])]));
  return (
    <div class="msg-user" classList={{ pending: !!props.waits }} data-seq={props.seq}>
      <Show when={text() || attached()}>
        <div
          class="bubble"
          classList={{ holds: attached() > 0, alone: images().length === 1 && attached() === 1, wide: text().length > 160 }}
          {...press}
          // (A file that has a menu of its own opens that.)
          onPointerDown={(e) => { if (!(e.target as Element).closest("[data-file]")) press.onPointerDown(e); }}
          onContextMenu={(e) => {
            // The long press opens our menu instead of the system's.
            if (touchUi()) e.preventDefault();
          }}
        >
          <Show when={images().length}>
            {/* (One that is still to come has its frame already: the part finds it as large as it draws it.) */}
            {sent(() => (
              <div class="bubble-images" data-n={images().length} style={images().length === 1 && !images()[0].src ? aloneShape(toldSize(images()[0].part)) : undefined}>
                <For each={images()}>{(img) => <button type="button" class="bubble-img" aria-label="View image">{img.src ? <img src={img.src} alt="" /> : <span class="coming" />}</button>}</For>
              </div>
            ), (part) => <part.OwnPictures images={images()} />)}
          </Show>
          <Show when={files().length}>
            <div class="msg-files">
              <For each={files()}>{(f) => {
                const slot = () => fileSlot({ name: f.name, mime: "" }, f.size);
                return sent(slot, (part) => <part.OwnFile file={f} chat={props.session?.info} slot={slot} />);
              }}</For>
            </div>
          </Show>
          <Show when={setsGoal(props.content)}><span class="msg-goal">Goal</span></Show>
          <Show when={text()}><OwnText words={words()} held={props.words === null} content={props.content} session={props.session} /></Show>
        </div>
      </Show>
      <div class="msg-foot">
        <div class="msg-actions">
          <CopyButton text={text} label="Copy message" size={14} class="sm" />
          <For each={props.extra}>{(a) => (
            <button type="button" class="icon-btn sm" aria-label={a.label} data-tip={a.label} onClick={a.onSelect}><Icon name={a.icon} size={14} /></button>
          )}</For>
          {/* A private chat keeps nothing to go back to. */}
          <Show when={props.session && props.seq !== undefined && !props.session.info.private}><MoreButton of={`your message “${truncate(text(), 40)}”`} open={menu} /></Show>
        </div>
        <Show when={props.state}>{(state) => <span class="msg-state">{state()}</span>}</Show>
      </div>
    </div>
  );
}

/** What else can be done with a message: one more sign beside Copy, the rest behind it. */
function MoreButton(props: { of: string; open: (at: HTMLElement) => void }) {
  return (
    <button type="button" class="icon-btn sm msg-more" aria-label={`More for ${props.of}`} aria-haspopup="menu" data-tip="More" onClick={(e) => props.open(e.currentTarget)}>
      <Icon name="more" size={14} />
    </button>
  );
}

export function AssistantText(props: { text: string; streaming?: boolean; seq?: number; visualKey?: string }) {
  const visuals = useContext(VisualPlacement);
  const placement = visuals && {
    owner: getOwner(),
    board: visuals.board,
    place: visuals.place,
    // As lib/visualPlaces.ts `blockKey`, which loads with the first visual.
    key: (at: number) => `${props.visualKey}#${at}`,
  };
  return (
    <div class="msg-assistant" data-seq={props.seq}>
      <Markdown text={props.text} streaming={props.streaming} answer placement={props.visualKey !== undefined ? placement : undefined} />
    </div>
  );
}


export function TurnFooter(props: { entry: AssistantEntry; first: number; session: SessionState; last: boolean; check?: UserEntry }) {
  // A turn stopped before it said anything has nothing to copy. Its entries are all here with its footer: only a
  // rewritten history can change that, not each entry that comes after them.
  const hasText = createMemo(() => props.session.hasOlderHistory ||
    (props.session.entriesVersion, !!turnText(unwrap(props.session.entries), props.first, props.entry.seq).trim()));
  const markdown = async () => {
    if (!props.session.hasOlderHistory) return turnText(props.session.entries, props.first, props.entry.seq);
    try { return await import("../../lib/history").then((m) => m.responseText(props.session.info.id, props.entry.seq)); }
    catch (e) { toastError(e, "Could not load the full response"); return ""; }
  };
  return (
    <div class="turn-foot" classList={{ last: props.last }}>
      {/* The button keeps its place when there is nothing to copy, so every footer starts the same way. */}
      <CopyButton text={markdown} copy={async (text) => ((await menuPart.load())?.copyAnswer ?? copyText)(text)} label="Copy response" size={14} class="sm" disabled={!hasText()} />
      <MoreButton of={`the answer of ${whenIn(props.entry.ts, true)}`} open={(at) => void menuPart.load().then((m) => m?.answerMenu(at, props.session, props.entry.seq, hasText() ? markdown : undefined))} />
      <button type="button" class="turn-meta" aria-haspopup="dialog" onClick={(e) => { const at = e.currentTarget; void menuPart.load().then((m) => m?.openFacts(at, props.session, props.entry, props.first)); }}>
        {[modelLabel(props.entry.model), when(props.entry.ts, true)].filter(Boolean).join(" · ")}
      </button>
    </div>
  );
}

/** "A failed (why); continuing with B for the rest of this turn." — the engine's model fallback. */
const FALLBACK = /^(.+?) failed \(([\s\S]*)\); continuing with (.+?) for the rest of this turn\.?$/;

export function NoticeLine(props: { level: NoticeLevel; text: string }) {
  const fallback = () => FALLBACK.exec(props.text.trim());
  return (
    <Show
      when={fallback()}
      fallback={
        <div class={`small-line notice notice-${props.level}`} role={props.level === "error" ? "alert" : "note"}>
          {/* A plain note has the mark of a turn's line: "Stopped" looks the same with work before it and without. */}
          <Show when={props.level !== "info"} fallback={<span class="work-mark"><Tessellate size={9} still /></span>}>
            <Icon name={props.level === "error" ? "alertCircle" : "alert"} size={14} />
          </Show>
          <span>{props.text.trim() === "Stopped." ? "Stopped" : props.level === "error" ? failure(props.text).why : claudeLimitText(props.text)}</span>
        </div>
      }
    >
      {(m) => (
        <div class="small-line notice notice-switch" role="note" title={props.text}>
          <Icon name="refresh" size={14} />
          <span>
            <b>Continued with {modelName(m()[3])}</b>{" "}
            <span class="switch-why">{modelName(m()[1])} failed: {m()[2]}</span>
          </span>
        </div>
      )}
    </Show>
  );
}

/** "anthropic/claude-sonnet-5-5" → the model's display name when it's known. */
function modelName(ref: string): string {
  const i = ref.indexOf("/");
  return (i > 0 && modelLabel({ provider: ref.slice(0, i), model: ref.slice(i + 1) })) || ref;
}

const LEARNED_PREFIX = /^\s*learned from this conversation\s*[—–:-]+\s*/i;
const KIND_LABEL: Record<LearnedItem["kind"], string> = { profile: "About you", note: "Note", skill: "Skill" };

/** A notice about what was learned: its items, or (older servers) parsed from its text. */
export function learnedItems(text: string, learned: LearnedItem[] | undefined): LearnedItem[] | null {
  if (Array.isArray(learned) && learned.length) return learned.filter((l) => l && typeof l.text === "string");
  if (!LEARNED_PREFIX.test(text)) return null;
  const items = text
    .replace(LEARNED_PREFIX, "")
    .split(/;\s+/)
    .map((part): LearnedItem | null => {
      const m = /^(about you|note|skill)\s*:\s*([\s\S]*)$/i.exec(part.trim());
      const kind = m ? (m[1].toLowerCase() === "about you" ? "profile" : (m[1].toLowerCase() as "note" | "skill")) : "note";
      const t = (m ? m[2] : part).trim();
      return t ? { kind, action: "added", text: t } : null;
    })
    .filter((x): x is LearnedItem => !!x);
  return items.length ? items : null;
}

/**
 * "Learned from this conversation": one calm, collapsible line ("Remembered
 * 3 things") that opens into what was saved — about you, notes and skills.
 */
export function LearnedNotice(props: { items: LearnedItem[] }) {
  const [open, setOpen] = createSignal(false);
  const kept = () => props.items.filter((i) => i.action !== "removed").length;
  const dropped = () => props.items.filter((i) => i.action === "removed").length;
  const things = (n: number) => `${n} ${n === 1 ? "thing" : "things"}`;
  const label = () => (kept() ? `Remembered ${things(kept())}` : `Forgot ${things(dropped())}`);
  const kinds = () => {
    const order: LearnedItem["kind"][] = ["profile", "note", "skill"];
    const have = new Set(props.items.map((i) => i.kind));
    return [kept() && dropped() ? `forgot ${dropped()}` : "", ...order.filter((k) => have.has(k)).map((k) => (k === "profile" ? "about you" : k === "note" ? "notes" : "skills"))].filter(Boolean);
  };
  return (
    <div class="learned">
      <button type="button" class="small-line learned-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Icon name="bookmark" size={14} />
        <b class="learned-label">{label()}</b>
        <span class="learned-kinds">{kinds().join(" · ")}</span>
        <Icon name="chevronDown" size={13} class="chev" />
      </button>
      <Show when={open()}>
        <ul class="small-more learned-list">
          <For each={props.items}>
            {(i) => (
              <li class="learned-item" classList={{ removed: i.action === "removed" }} data-kind={i.kind}>
                <span class="learned-kind">{KIND_LABEL[i.kind] ?? "Note"}</span>
                <span class="learned-text">{i.text}</span>
                <Show when={i.action !== "added"}>
                  <span class="learned-action">{i.action === "updated" ? "updated" : "removed"}</span>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

export function CompactionDivider(props: { entry: CompactionEntry }) {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="compaction" data-seq={props.entry.seq}>
      <button type="button" class="small-line compaction-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Icon name="compress" size={14} />
        <span class="compaction-label">Older part shortened, nothing deleted</span>
        <Icon name="chevronDown" size={13} class="chev" />
      </button>
      <Show when={open()}>
        <div class="small-more compaction-body">
          <Show when={props.entry.tokens_before > 0}>
            <p class="compaction-size">{fmtTokens(props.entry.tokens_before)} tokens before{props.entry.tokens_after > 0 ? `, ${fmtTokens(props.entry.tokens_after)} after` : ""}</p>
          </Show>
          <Show when={props.entry.external} fallback={<Markdown text={props.entry.summary} />}>
            <p>Claude Code shortened its own copy of this chat and keeps its summary to itself. Everything said is still here.</p>
          </Show>
        </div>
      </Show>
    </div>
  );
}

export function StopLine(props: { entry: AssistantEntry }) {
  const text = () => {
    const e = props.entry;
    if (e.error) return e.error;
    if (e.stop === "aborted") return "Stopped";
    if (e.stop === "length") return "The reply was cut off";
    return "The model returned an error";
  };
  const level = (): NoticeLevel => (props.entry.stop === "aborted" ? "info" : props.entry.stop === "length" ? "warning" : "error");
  return <NoticeLine level={level()} text={text()} />;
}

/** What happened to the chat itself, for the person: their files were put back, or the server restarted under its agent. Then which files. */
export function noteWords(text: string): [string, string] {
  const files = [...text.matchAll(/(?:Restored|Deleted|as they are now): (.+?)\.(?= [A-Z]|$)/g)].flatMap((m) => m[1].split(", "));
  return [!files.length ? "The server restarted, the work went on" : /as they are now/.test(text) ? "Rewound to here, files kept" : "Files put back", files.join(", ")];
}
export function HarnessNote(props: { entry: UserEntry }) {
  const words = () => noteWords(plainText(props.entry.content));
  return (
    <div class="harness" role="note" data-seq={props.entry.seq}>
      <div class="small-line harness-head">
        <Icon name={words()[1] ? "rewind" : "refresh"} size={14} />
        <b class="harness-label">{words()[0]}</b>
        <span class="harness-text">{words()[1]}</span>
      </div>
    </div>
  );
}

export const wokePart = onDemand(() => import("./Woke"));

/** The chat went on by itself. After how long, and why, follows on the same line (Woke.tsx). */
function WakeNote(props: { entry: UserEntry; session: SessionState }) {
  void wokePart.load();
  return (
    <div role="note" data-seq={props.entry.seq}>
      <Show when={wokePart.get()} fallback={<div class="small-line wake-head"><Icon name="clock" size={14} /><b>Went on by itself</b></div>}>
        {(part) => <Dynamic component={part().Woke} {...props} />}
      </Show>
    </div>
  );
}

/** "[The user set the goal…]" notes: one quiet inscription line. */
export function GoalNote(props: { entry: UserEntry }) {
  const goal = () => goalNote(plainText(props.entry.content));
  return (
    <div class="small-line goal-note" role="note">
      <Icon name="flag" size={14} />
      <b class="goal-note-label">{goal() !== null ? "Goal set" : "Goal cleared"}</b>
      <Show when={goal()}>
        <span class="goal-note-text">{goal()}</span>
      </Show>
    </div>
  );
}

/**
 * Who wrote a message that isn't the user's: a bot, another chat's agent
 * (`chat:<id>`; `chat:` alone for older messages whose chat isn't known),
 * or a scheduled job (`job:<id>`).
 */
export function authorInfo(author: string): { kind: "bot" | "chat" | "job"; name: string; tag?: string; id?: string } {
  if (author.startsWith("chat:")) {
    const id = author.slice(5);
    const info = id ? state.sessions[id]?.info : undefined;
    const title = info?.title?.trim();
    return {
      kind: "chat",
      id: info ? id : undefined,
      name: title || (id ? "Another chat" : "One of your chats"),
      tag: info?.kind === "subagent" ? "helper" : "agent",
    };
  }
  if (author.startsWith("job:")) {
    const job = state.jobs.find((j) => j.id === author.slice(4));
    return { kind: "job", name: job?.name || "Scheduled job", tag: "scheduled" };
  }
  const bot = botById(author);
  return { kind: "bot", name: bot?.name ?? "Removed bot", tag: bot ? `@${bot.handle}` : undefined };
}

/**
 * Who is talking: a bot's picture and name; another chat's agent or a job by name. `ts`: only for a message without a
 * line of its own under it that says when.
 */
export function Speaker(props: { author: string; ts?: number; typing?: boolean }) {
  const bot = () => botById(props.author);
  const who = () => authorInfo(props.author);
  return (
    <div
      class="speaker"
      classList={{ "speaker-other": who().kind !== "bot" }}
      data-author={who().kind}
      style={{ "--bot": botColor(bot()?.color) }}
      role={props.typing ? "status" : undefined}
    >
      <Show when={who().kind !== "bot"} fallback={<BotAvatar bot={bot()} size={26} />}>
        <span class="speaker-icon" aria-hidden="true">
          <Icon name={who().kind === "job" ? "clock" : "chat"} size={14} />
        </span>
      </Show>
      <Show when={who().id} fallback={<span class="speaker-name">{who().name}</span>}>
        <button type="button" class="speaker-name" title="Open this chat" onClick={() => openSession(who().id!, { newPane: true })}>
          {who().name}
        </button>
      </Show>
      <Show when={who().kind !== "bot" && who().tag}>
        <span class="speaker-handle">{who().tag}</span>
      </Show>
      <Show when={props.typing}>
        <span class="speaker-typing">
          <Tessellate size={8} />
          is typing
        </span>
      </Show>
      <Show when={props.ts && !props.typing}>
        <time class="speaker-time">{when(props.ts!, true)}</time>
      </Show>
    </div>
  );
}

/**
 * A message someone other than the user wrote on the "user" side: a bot in
 * a private bot conversation, another chat's agent handing work over, a
 * subagent's task, a scheduled job's instructions.
 */
export function AuthoredMessage(props: { entry: UserEntry; author: string; session: SessionState }) {
  if (props.author === WOKE) return <WakeNote entry={props.entry} session={props.session} />;
  const text = () => plainText(props.entry.content);
  // A bot's reply to work this chat handed it: a quiet card, like a helper's report.
  const reply = createMemo(() => parseBotReply(text()));
  return (
    <Show
      when={reply()}
      fallback={
        <div class="msg-authored" data-seq={props.entry.seq}>
          <Speaker author={props.author} ts={props.entry.ts} />
          <div class="msg-assistant authored-body">
            <Markdown text={text()} />
          </div>
        </div>
      }
    >
      {(r) => <BotReplySlot entry={props.entry} author={props.author} reply={r()} />}
    </Show>
  );
}
