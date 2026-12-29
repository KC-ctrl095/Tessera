// What the user said and the agent has not read yet: on its way to the server (`Unsent`), or there and
// waiting for the working agent (`Unread`). It is in the chat from the tap on Send and looks like every
// other message. Until it is read it can be changed or taken back.
import { For, Show, createMemo, createSignal, onCleanup, untrack, type Signal } from "solid-js";
import type { ContentPart } from "../../proto/ContentPart";
import type { QueuedAttachments } from "../../proto/QueuedAttachments";
import type { QueuedMessage } from "../../proto/QueuedMessage";
import { backend } from "../../lib/backend";
import { PASTED_NAME, humanBytes, typedText, type Attachment } from "../../lib/images";
import { stillThere } from "../../lib/editing";
import { callArgs } from "../../lib/liveToolLabel";
import { native } from "../../lib/native";
import { inWords, known, label, markFor, type Mark, type Words } from "../../lib/marks";
import { drop, retry, tooLarge } from "../../lib/outbox";
import { heldAs } from "../../lib/saved";
import { messageAttachments } from "../../lib/sentAttachments";
import { findSecrets } from "../../lib/typedSecrets";
import { api, call, isBotDm, state, type PendingSend, type SessionState } from "../../lib/store";
import { offlineLate, toast, toastError } from "../../lib/ui";
import { awayFor } from "../../lib/updateState";
import { plural, touchUi, uid } from "../../lib/util";
import { attachmentsPreparing, carryDraft, composerAttachments, draftIdentity, focusComposer, getDraft, isPrivatePane, setDraft, setPaneContent, stageAttachments } from "../../lib/workspace";
import { UserMessage } from "./Messages";

const idOf = (q: QueuedMessage) => q.client_id ?? q.edit_id ?? q.text;
const sizeOf = (data: string) => Math.floor((data.length * 3) / 4);
const read = (e: unknown) => (e as { code?: string } | null)?.code === "not_found";
/** As the chat shows a message: its pictures and what its names stand for, the words, its files. */
const shown = (text: string, sent?: PendingSend): ContentPart[] => [
  ...(sent?.content.filter((p) => !typedText([p])) ?? []),
  { type: "text", text },
  ...(sent?.files.map((f) => ({ type: "text" as const, text: `[Attached file: ${f.name} · ${humanBytes(sizeOf(f.data))}]` })) ?? []),
];
const attached = (sent: PendingSend) => [...messageAttachments(sent.content), ...sent.files.map(file)];

/** The words of messages the server has not looked at yet, by ID, as far as it will take something out of them. */
const drawn = new Map<string, Words>();
/** What the server will take out of a message is out of it from its first frame on. */
export function untaken(text: string, id: string, hidden: boolean): Words {
  // (Not connected yet: as it is with most. A server that doesn't say reads no sentences.)
  const takes = state.server ? state.server.takes_typed : "auto";
  const words: Words = [];
  let at = 0;
  for (const s of findSecrets(text, !!takes)) {
    if (takes === "off" && !s.what.startsWith("Claude")) continue;
    words.push(text.slice(at, s.start), {
      what: label(s.what),
      soon: hidden || s.never ? "removed" : takes === "chat_only" || (takes === "ask" && s.once) ? "kept" : takes === "ask" ? "ask" : "saved",
    });
    at = s.end;
  }
  words.push(text.slice(at));
  if (at) drawn.set(id, words);
  return words;
}
/** What `$name` in message `id` was here before it left: the server's word for it is a moment behind the message. */
function leaving(chat: string, name: string, id: string, text: string): Mark | undefined {
  // (One that waits as a card was not drawn before.)
  const session = state.sessions[chat], sent = drawn.has(id) ? undefined : session?.pending.find((p) => p.id === id);
  if (sent) untaken(typedText(sent.content, ""), id, !!session.info.private);
  const words = drawn.get(id);
  return words && markFor(words, text, name);
}
/** What stands for a name the chat has no notice about: just sent, or written by its name (a message brought back to change it has that). */
export const markOf = (chat: string, name: string, id?: string, text?: () => string): Mark | undefined =>
  (id && text && leaving(chat, name, id, text())) || known.get(`${chat} ${name}`) || known.get(name) || heldAs(name, chat);

/** Back into the message box, before what is being written there. The box is this chat's, whatever the tile shows by now. */
export function messageBox(pane: string) {
  const box = draftIdentity(pane), hidden = isPrivatePane(pane);
  return {
    empty: () => !getDraft(pane, box).trim() && !composerAttachments(box).length && !attachmentsPreparing(box),
    take(text: string, files: Attachment[], focus = true) {
      const draft = getDraft(pane, box);
      setDraft(pane, draft.trim() ? `${text}\n\n${draft}` : text, box, hidden);
      stageAttachments(pane, files, box, hidden);
      if (focus && draftIdentity(pane) === box) focusComposer(pane);
    },
  };
}

/**
 * A message that waits on the server comes back into the message box. Out of the queue first: from then on
 * the agent can't read it. `quietly` (nobody asked for this one): only into an empty box, and only whole.
 */
export async function takeBack(session: SessionState, pane: string, q: QueuedMessage, quietly?: boolean) {
  const sid = session.info.id, box = messageBox(pane), sent = session.pending.find((p) => p.id === q.client_id);
  const { attachments, missing } = sent ? { attachments: attached(sent), missing: [] }
    : q.attachments && q.edit_id ? await kept(sid, q.edit_id) : { attachments: [], missing: [] };
  const at = session.queued.findIndex((x) => idOf(x) === idOf(q));
  if (at < 0 || (quietly && (missing.length || !box.empty()))) return;
  await api.dequeue(sid, at, q.edit_id);
  // On a phone the keyboard comes when it is asked for.
  box.take(typedText([{ type: "text", text: q.text }]), attachments, !(quietly && touchUi()));
  if (missing.length) toast({ level: "info", message: `Attach ${missing.join(", ")} again.` });
}

/** Not with the server yet. It goes by itself when it can, and says so only when that takes a while. */
export function Unsent(props: { session: SessionState; paneId: string; message: PendingSend; last: boolean; mark: (name: string) => Mark | undefined }) {
  const m = props.message, id = m.id;
  const chat = () => props.session.info.id;
  const [late, setLate] = createSignal(false);
  const timer = setTimeout(setLate, 1000, true);
  /** How much of a big one has left this device, in percent. */
  const [gone, setGone] = createSignal(0);
  const size = [...m.files, ...m.content].reduce((n, f) => n + ("data" in f ? (f.data as string).length : 0), 0);
  const watch = size < 200_000 ? undefined : setInterval(async () => {
    const left = m.going ? await native<number>("unsent") ?? backend.unsent?.() : 0;
    setGone((was) => !m.going ? 0 : left ? Math.max(0, Math.floor(100 - 100 * left / size)) : was && 99);
  }, 400);
  onCleanup(() => { clearTimeout(timer); clearInterval(watch); });
  /** As it is it can't go, now or later: it holds too much, or its chat is gone. */
  const stuck = () => !!m.refused && (tooLarge(m) || !!props.session.deleted);
  const edit = () => {
    const { paneId } = props, { info, deleted } = props.session, text = typedText(m.content), files = attached(m);
    const hidden = isPrivatePane(paneId), written = draftIdentity(paneId);
    if (deleted) {
      // The words begin a new chat, as private as theirs was and with the same bot. First of all: with its last
      // message the deleted chat goes, and every tile that still shows it.
      setPaneContent(paneId, { type: "chat", sessionId: null, draft: hidden ? { private: true } : info.bot_id ? { botId: info.bot_id } : undefined });
      carryDraft(written, draftIdentity(paneId));
    }
    drop(info.id, id);
    // Changed before, and what it was is still there: it goes on being that one.
    if (m.edits && stillThere(props.session, m.edits)) void import("../../lib/rewindAction").then((r) => r.putIn(paneId, m.edits!, text, files));
    else messageBox(paneId).take(text, files);
  };
  const word = () => !props.last || m.sent ? "" : offlineLate() ? awayFor() ? "Goes out after the update" : "Waiting for the network"
    : late() ? gone() ? `Sending ${gone()}%` : "Sending" : "";
  const words = createMemo(() => untaken(typedText(m.content, ""), id, !!props.session.info.private).flatMap((w) => typeof w === "string" ? inWords(w, props.mark) : [w]));
  return (
    <div class="item item-user unsent">
      <UserMessage
        content={shown(typedText(m.content, "$&"), m)}
        words={words()}
        waits={m.waits && !m.refused}
        extra={m.going || m.sent ? [] : [
          ...(stuck() ? [] : [{ label: "Edit", icon: "pencil" as const, onSelect: edit }]),
          ...(m.refused ? [] : [{ label: "Remove", icon: "x" as const, onSelect: () => drop(chat(), id) }]),
        ]}
        state={m.refused ? <>
          <span class="msg-why" role="alert">{m.refused}</span>
          {stuck() ? <button type="button" class="msg-do" onClick={edit}>Edit</button>
            : <button type="button" class="msg-do" onClick={() => retry(chat(), id)}>Retry</button>}
          <button type="button" class="msg-do" onClick={() => drop(chat(), id)}>Remove</button>
        </> : word() && <span role="status">{word()}</span>}
      />
    </div>
  );
}

const handOver = (from: HTMLElement, pane: string) => {
  const at = document.activeElement;
  if (at && from.contains(at) && at.matches(":focus-visible")) focusComposer(pane);
};

/** By the ID a message was sent with, the approvals that close for it by themselves: open `before` it, or when it was `asked`
 *  to be read now. Kept with the message: given to Claude Code, it goes on in another bubble, and they may still be open. */
const offers = new Map<string, { before: string[]; asked: Signal<string[] | undefined> }>();

/**
 * Before the word Sent, as long as the message would wait. Thinking gives way to it within seconds, and so does
 * whatever runs. An answer or a call that is being written is finished first (`writing`), and an approval the agent
 * asks for after it was sent stays open over it: that is all there is to hurry. A helper's card has nothing to do
 * with it and stays whatever is said here, those of Claude Code's own helpers too: their calls are not in this chat.
 */
function ReadNow(props: { session: SessionState; paneId: string; message: string; id: string | null | undefined; writing?: boolean }) {
  const cards = createMemo(() => props.session.approvals.filter((a) => !a.helper && callArgs(props.session, a.call_id) !== undefined).map((a) => a.id));
  const { before, asked: [asked, setAsked] } = untrack(() => {
    if (!offers.has(props.message)) offers.set(props.message, { before: cards(), asked: createSignal() });
    return offers.get(props.message)!;
  });
  const opened = createMemo<boolean>((was) => was || cards().some((id) => !before.includes(id)), false);
  const writing = createMemo(() => {
    const st = props.writing && props.session.streaming;
    return !!st && !st.ended && st.content.some((p) => p?.type === "tool_call" || (p?.type === "text" && !!p.text.trim()));
  });
  const hurry = () => {
    const { info } = props.session;
    return (cards().some((id) => !asked()?.includes(id)) || (writing() && !asked())) && state.ready && !!state.server?.reads_now && !!props.id
      && !info.working_for && (info.kind === "chat" || isBotDm(info));
  };
  const readNow = () => {
    setAsked(cards());
    api.interruptQueued(props.session.info.id, 0, props.id!, () => {}).catch((e) => {
      if (read(e)) return;
      setAsked(undefined);
      toastError(e, "Could not hand it over");
    });
  };
  return (
    <Show when={hurry()}>
      <button ref={(el) => onCleanup(() => handOver(el, props.paneId))} type="button" class="msg-now" classList={{ stays: opened() }} onClick={readNow}>Read now</button>
    </Show>
  );
}

/** Under a message Claude Code has (`id`: the one it was sent with) and has not taken up yet. */
export const given = (session: SessionState, pane: string, id: string) => <><ReadNow session={session} paneId={pane} message={id} id={id} /><span>Sent</span></>;

/** `rows`: the messages of `session.queued` that wait in the chat, oldest first. */
export function Unread(props: { session: SessionState; paneId: string; rows: QueuedMessage[]; last: boolean; mark: (name: string, id?: string, text?: () => string) => Mark | undefined }) {
  // By ID: a new list from the server (or an edit elsewhere) keeps every bubble where it is.
  const ids = createMemo(() => props.rows.map(idOf), [], { equals: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]) });
  return <For each={ids()}>{(id, i) => <Waiting {...props} id={id} last={props.last && i() === ids().length - 1} />}</For>;
}

function Waiting(props: Parameters<typeof Unread>[0] & { id: string }) {
  const row = createMemo<QueuedMessage>((was) => props.rows.find((q) => idOf(q) === props.id) ?? was, props.rows.find((q) => idOf(q) === props.id)!);
  /** As this device sent it: its pictures and files need no second trip. */
  const mine = createMemo(() => props.session.pending.find((p) => p.id === row().client_id));
  const content = createMemo(() => shown(row().text, mine()));

  const at = () => props.session.queued.findIndex((q) => idOf(q) === props.id);
  let busy = false;
  const take = async (edit: boolean) => {
    if (busy || at() < 0) return;
    busy = true;
    try {
      await (edit ? takeBack(props.session, props.paneId, row()) : api.dequeue(props.session.info.id, at(), row().edit_id));
    } catch (e) {
      if (read(e)) toast({ level: "info", message: "The agent has read it already." });
      else toastError(e, edit ? "Could not change it" : "Could not remove it");
    } finally {
      busy = false;
    }
  };

  // What is pressed here goes away with that: the keyboard goes on in the message box.
  let el!: HTMLDivElement;
  onCleanup(() => handOver(el, props.paneId));

  const words = createMemo(() => [
    !mine() && row().attachments ? plural(row().attachments!, "attachment", "attachments") : "",
    props.last ? "Sent" : "",
  ].filter(Boolean).join(" · "));
  const foot = <>
    <Show when={props.last}><ReadNow session={props.session} paneId={props.paneId} message={props.id} id={row().edit_id} writing /></Show>
    <span>{words()}</span>
  </>;

  return (
    <div ref={el} class="item item-user">
      <UserMessage
        content={content()}
        mark={(name) => props.mark(name, row().client_id ?? undefined, () => row().text)}
        extra={[
          { label: "Edit", icon: "pencil", onSelect: () => void take(true) },
          { label: "Remove", icon: "x", onSelect: () => void take(false) },
        ]}
        state={words() && foot}
      />
    </div>
  );
}

const file = (f: { name: string; mime: string; data: string }): Attachment => ({
  id: uid(), kind: "file", name: f.name, mime: f.mime, data: f.data, preview: "", width: 0, height: 0, size: sizeOf(f.data),
  ...(PASTED_NAME.test(f.name) ? { pasted: new TextDecoder().decode(Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))) } : {}),
});

/** On a device that did not send it: the pictures come from the server, other files stay there. */
async function kept(session_id: string, id: string) {
  const { files } = await call<QueuedAttachments>({ method: "get_queued_attachments", params: { session_id, id } });
  return {
    attachments: messageAttachments(files.flatMap((f) => f.image ?? [])).map((a, i) => ({ ...a, name: files.filter((f) => f.image)[i].name })),
    missing: files.filter((f) => !f.image).map((f) => f.name),
  };
}
