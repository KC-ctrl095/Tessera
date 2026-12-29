// What waits for later: follow-ups while the agent works, a round of a room, and what a stopped chat
// kept back. A message for the working agent is in the chat itself (Unread.tsx).
// When they go out is said once, above them. By its handle (with a mouse anywhere on it) a card is dragged
// to another place, pressed it offers the first and the last.
import { afterMotion } from "../../lib/motion";
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, type Accessor, type Setter } from "solid-js";
import { unwrap } from "solid-js/store";
import type { QueuedMessage } from "../../proto/QueuedMessage";
import type { QueuedAttachmentEdit } from "../../proto/QueuedAttachmentEdit";
import type { QueuedAttachments } from "../../proto/QueuedAttachments";
import { dropped, mayBeFiles } from "../../lib/fileDrop";
import { attachmentInput, attachmentPicker } from "./AttachmentInput";
import { dropHint, press } from "../../lib/dragState";
import { imageSrc, type Attachment } from "../../lib/images";
import { moved } from "../../lib/pins";
import { api, call, inChat, isBusy, isRoom, loadSession, setState, state, type SessionState } from "../../lib/store";
import { toastError } from "../../lib/ui";
import { makesLine, reducedMotion, touchUi } from "../../lib/util";
import { openViewer } from "../../lib/viewer";
import { inWords, marksOf, type Mark } from "../../lib/marks";
import { Icon } from "../icons";
import { openMenu } from "../primitives";
import { Said } from "./Messages";
import { unreadPart } from "./Transcript";

interface Card {
  /** Which item of the queue this is (its text and which copy): changes when edited. */
  key: string;
  msg: Accessor<QueuedMessage>;
  setMsg: Setter<QueuedMessage>;
  leaving: Accessor<boolean>;
  setLeaving: Setter<boolean>;
  /** Taken back with its ×. */
  removed?: boolean;
  el?: HTMLElement;
}

function QueueTag(props: { name: string; preview?: string; picture: boolean; remove: () => void }) {
  const what = () => <>
    <Show when={props.preview}><img src={props.preview} alt={props.name} /></Show>
    <span class="file-chip-name">{props.name}</span>
  </>;
  return <span class="file-chip" title={props.name}>
    <Show when={props.picture && props.preview} fallback={what()}>
      <button type="button" class="qtag-view" aria-label={`View ${props.name}`} onMouseDown={(e) => touchUi() || e.preventDefault()}
        onClick={() => openViewer([{ src: props.preview, alt: props.name, name: props.name }])}>{what()}</button>
    </Show>
    <button type="button" aria-label={`Remove ${props.name}`} onClick={props.remove}><Icon name="x" size={12} /></button>
  </span>;
}

/** Older servers key cards by text and its copy number. */
function keyed(list: readonly QueuedMessage[]): { key: string; msg: QueuedMessage }[] {
  const seen = new Map<string, number>();
  return list.map((msg) => {
    if (msg.edit_id) return { key: msg.edit_id, msg };
    const n = (seen.get(msg.text) ?? 0) + 1;
    seen.set(msg.text, n);
    return { key: `${msg.text}\u0000${n}`, msg };
  });
}

export function QueueCards(props: { session: SessionState }) {
  const [cards, setCards] = createSignal<Card[]>([]);
  const [editing, setEditing] = createSignal<Card | null>(null);
  const [pending, setPending] = createSignal(false);
  /** Cards by key, so each keeps its element, edit state and animations. */
  const pool = new Map<string, Card>();
  /** An edit just saved: its card keeps its place when the new text arrives. */
  let renamed: { card: Card; text: string; preview: string } | null = null;
  const sid = () => props.session.info.id;
  const marks = createMemo(() => (props.session.entriesVersion, marksOf(unwrap(props.session.entries), props.session.queued, sid())));
  const idOf = (q: QueuedMessage) => q.client_id ?? q.edit_id;

  createEffect(
    on(
      () => keyed(props.session.queued.map((q) => ({ ...q }))).filter((c) => !inChat(props.session.info, c.msg)),
      (next) => {
        if (renamed) {
          const r = renamed;
          renamed = null;
          const hit = next.find((c) => (c.msg.text === r.text || c.msg.text === r.preview) && !pool.has(c.key));
          if (hit && pool.get(r.card.key) === r.card) {
            pool.delete(r.card.key);
            r.card.key = hit.key;
            pool.set(hit.key, r.card);
          }
        }
        const out: Card[] = next.map(({ key, msg }) => {
          let c = pool.get(key);
          if (!c) {
            const [m, setMsg] = createSignal(msg);
            const [l, setLeaving] = createSignal(false);
            c = { key, msg: m, setMsg, leaving: l, setLeaving };
            pool.set(key, c);
          } else {
            c.setMsg(msg);
            c.setLeaving(false);
          }
          return c;
        });
        // One taken back stays a moment where it was, fading out. One whose message went into the chat gives its
        // place up in the same step: fading, it held the chat up and let it fall under the pointer afterwards.
        cards().forEach((c, i) => {
          if (out.includes(c)) return;
          if (reducedMotion() || !c.el || !c.removed) {
            pool.delete(c.key);
            return;
          }
          c.setLeaving(true);
          out.splice(Math.min(i, out.length), 0, c);
        });
        if (editing() && !next.some((x) => x.key === editing()!.key && !x.msg.interrupt)) setEditing(null);
        setCards(out);
      },
    ),
  );

  const indexOf = (c: Card) => keyed(props.session.queued).findIndex((x) => x.key === c.key);

  const remove = (c: Card) => {
    const i = indexOf(c);
    if (i < 0) return;
    c.removed = true;
    api.dequeue(sid(), i, c.msg().edit_id ?? undefined).catch((e) => toastError(e, "Could not remove it"));
  };
  const busy = () => isBusy(props.session.info);
  // Said now, the working agent reads it within seconds and goes on. Not in a busy channel round or a
  // bot handoff, and a stopped chat of an older server would not start with it.
  const canSend = () => {
    const { info, approvals } = props.session;
    if (!state.ready || info.working_for) return false;
    return busy() ? info.kind !== "channel" : !!state.server?.scoped_stop && !approvals.length;
  };
  const send = async (c: Card) => {
    if (pending() || editing() === c || c.leaving() || c.msg().interrupt || !canSend()) return;
    const i = indexOf(c), sessionId = sid();
    if (i < 0) return;
    setPending(true);
    try {
      await api.steerQueued(sessionId, i, c.msg().edit_id);
    } catch (e) {
      toastError(e, "Could not send it");
      if ((e as { code?: string }).code === "not_found" && state.sessions[sessionId] === props.session)
        void loadSession(sessionId, true).catch(() => {});
    } finally {
      setPending(false);
    }
  };
  /** Those it can change places with: they wait for the same moment. */
  const peers = (c: Card) => !state.server?.moves_queued || !c.msg().edit_id || c.msg().interrupt ? []
    : cards().filter((x) => !x.leaving() && !x.msg().interrupt && x.msg().steer === c.msg().steer).map((x) => x.key);
  /** Put it before or after the card `at`: here at once, and back if the server says no. */
  const put = (c: Card, at: string, after: boolean) => {
    const was = [...props.session.queued], sessionId = sid(), ids = moved(peers(c), c.key, at, after);
    const before = ids[ids.indexOf(c.key) + 1];
    if (at === c.key || !props.session.queued.some((q) => q.edit_id === c.key)) return;
    const own = was.find((q) => q.edit_id === c.key)!, rest = was.filter((q) => q !== own);
    const i = before ? rest.findIndex((q) => q.edit_id === before) : rest.length;
    setState("sessions", sessionId, "queued", [...rest.slice(0, i), own, ...rest.slice(i)]);
    call<null>({ method: "move_queued", params: { session_id: sessionId, id: c.key, before } }).catch((e) => {
      if (state.sessions[sessionId]) setState("sessions", sessionId, "queued", was);
      toastError(e, "Could not move it");
    });
  };
  const when = () => isRoom(props.session.info) ? "New round" : busy() ? "After this turn" : "Not sent yet";
  const save = async (c: Card, draft: string, attachments?: QueuedAttachmentEdit) => {
    const i = indexOf(c), text = draft.trim();
    if (i < 0) return;
    if (!attachments) {
      const cur = c.msg();
      if (text === cur.text.trim()) return;
      if (!text && !cur.attachments) return api.dequeue(sid(), i, c.msg().edit_id ?? undefined);
      // Older servers key cards by their text, which may be a one-line preview.
      renamed = { card: c, text, preview: text.split("\n").map((l) => l.trim()).find(Boolean) ?? text };
    }
    try {
      unreadPart.get()?.untaken(text, idOf(c.msg()) ?? "", !!props.session.info.private);
      await call<null>({ method: "edit_queued", params: { session_id: sid(), index: i, text, attachments } });
    } catch (e) {
      renamed = null;
      throw e;
    }
  };

  return (<>
    <Show when={cards().length}><div class="qhead" data-count={cards().length}>{when()}</div></Show>
    <div class="qcards" role="list" aria-label={when()}>
      <For each={cards()}>
        {(c) => (
          <QueueCard
            card={c}
            peers={peers(c)}
            onPut={(at, after) => put(c, at, after)}
            mark={(name) => marks().get(name) ?? unreadPart.get()?.markOf(sid(), name, idOf(c.msg()), () => c.msg().text)}
            busy={busy()}
            canSend={canSend()}
            pending={pending()}
            editing={editing() === c}
            onGone={() => {
              if (pool.get(c.key) === c) pool.delete(c.key);
              setCards((l) => l.filter((x) => x !== c));
            }}
            onEdit={() => setEditing(c)}
            onCancel={() => setEditing(null)}
            sessionId={sid()}
            privateChat={!!props.session.info.private}
            onSave={(t, a) => save(c, t, a)}
            onSend={() => void send(c)}
            onRemove={() => remove(c)}
          />
        )}
      </For>
    </div>
  </>);
}

function QueueCard(props: {
  card: Card;
  /** The cards it can change places with, itself among them. */
  peers: string[];
  onPut: (at: string, after: boolean) => void;
  mark: (name: string) => Mark | undefined;
  busy: boolean;
  canSend: boolean;
  pending: boolean;
  editing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  sessionId: string;
  privateChat: boolean;
  onSave: (text: string, attachments?: QueuedAttachmentEdit) => Promise<unknown>;
  onSend: () => void;
  onRemove: () => void;
  onGone: () => void;
}) {
  const m = () => props.card.msg();
  const words = createMemo(() => inWords(m().text, props.mark));
  const disabled = () => props.card.leaving() || props.pending;
  let el!: HTMLDivElement;
  let input: HTMLTextAreaElement | undefined;
  const [draft, setDraft] = createSignal("");
  const [details, setDetails] = createSignal<QueuedAttachments>();
  const [kept, setKept] = createSignal<number[]>([]);
  const [added, setAdded] = createSignal<Attachment[]>([]);
  const [preparing, setPreparing] = createSignal(0);
  const [saving, setSaving] = createSignal(false);
  const [loadFailed, setLoadFailed] = createSignal(false);
  let generation = 0;
  const touch = touchUi();
  const enabled = () => props.editing && !!details() && !saving();
  const [dragging, setDragging] = createSignal(false);
  const attachment = attachmentInput({
    privateChat: () => props.privateChat, textarea: () => input, enabled,
    prepare: () => {
      const turn = generation;
      let finished = false;
      setPreparing(n => n + 1);
      return {
        count: () => kept().length + added().length,
        append: (file) => { if (turn === generation) setAdded(list => [...list, file]); },
        finish: () => {
          if (!finished && turn === generation) setPreparing(n => n - 1);
          finished = true;
        },
      };
    },
    pasteKey: () => String(generation),
    pasteText: (t) => {
      if (!t || !input?.isConnected) return;
      input.focus({ preventScroll: true });
      if (!document.execCommand("insertText", false, t)) input.setRangeText(t, input.selectionStart, input.selectionEnd, "end");
      setDraft(input.value);
      fit();
    },
  });
  const picker = attachmentPicker({ touch, privateChat: () => props.privateChat, add: attachment.addFiles });
  const canSave = () => !saving() && !preparing() && (!m().edit_id || (!!details() && !!(draft().trim() || kept().length || added().length)));
  const save = async () => {
    if (!canSave()) return;
    const turn = generation, loaded = details(), id = m().edit_id;
    setSaving(true);
    try {
      await props.onSave(draft(), loaded && id ? {
        id, revision: loaded.revision, keep: kept(), add: added().map(({ name, mime, data }) => ({ name, mime, data })),
      } : undefined);
      if (turn === generation) props.onCancel();
    } catch (e) {
      if (turn === generation) toastError(e, "Could not change it");
    } finally {
      if (turn === generation) setSaving(false);
    }
  };
  const files = () => (m().attachments === 1 ? "1 attachment" : `${m().attachments} attachments`);

  queueMicrotask(() => { props.card.el = el; });
  createEffect(on(props.card.leaving, (leaving) => {
    if (leaving && el) onCleanup(afterMotion(el, "animation", "queue-leave", "--t", props.onGone));
  }));

  const fit = () => {
    if (!input) return;
    input.style.height = "0px";
    input.style.height = `${Math.min(160, input.scrollHeight)}px`;
  };
  const focus = () => queueMicrotask(() => {
    if (!input?.isConnected) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
    fit();
  });
  createEffect(on(() => props.editing, (editing) => {
    const turn = ++generation;
    setDetails(undefined);
    setKept([]);
    setAdded([]);
    setPreparing(0);
    setSaving(false);
    setLoadFailed(false);
    if (!editing) return;
    setDraft(m().text);
    const id = m().edit_id;
    if (!id) { focus(); return; }
    void call<QueuedAttachments>({ method: "get_queued_attachments", params: { session_id: props.sessionId, id } }).then((loaded) => {
      if (turn !== generation) return;
      setDraft(loaded.text);
      setKept(loaded.files.map((_, i) => i));
      setDetails(loaded);
      focus();
    }).catch((e) => {
      if (turn !== generation) return;
      setLoadFailed(true);
      toastError(e, "Could not open attachments");
    });
  }));
  onCleanup(() => { generation++; });

  const movable = () => props.peers.length > 1 && !props.editing && !disabled();
  const lift = (e: PointerEvent & { currentTarget: HTMLElement }) => {
    const grip = (e.target as Element).closest(".qgrip");
    if (!movable() || (!grip && (e.pointerType === "touch" || (e.target as Element).closest("button")))) return;
    const { key } = props.card, peers = props.peers;
    press(e, () => ({
      kind: "payload",
      label: m().text || files(),
      // (The place between two cards is the lower one's upper side.)
      hitTest: (_x, y) => {
        const rows = [...el.parentElement!.querySelectorAll<HTMLElement>("[data-q]")].filter((r) => peers.includes(r.dataset.q!));
        const next = rows.find((r) => { const b = r.getBoundingClientRect(); return y < b.top + b.height / 2; });
        return { pin: (next ?? rows.at(-1)!).dataset.q!, after: !next };
      },
      drop: (hint) => "pin" in hint && hint.pin !== key && (props.onPut(hint.pin, hint.after), true),
    }));
  };
  const dropping = (after: boolean) => { const h = dropHint(); return !!h && "pin" in h && h.pin === props.card.key && h.after === after; };
  return (
    <div
      ref={el}
      class="qcard"
      role="listitem"
      data-q={props.card.key}
      onPointerDown={lift}
      classList={{ now: !!m().interrupt, leaving: props.card.leaving(), editing: props.editing, drag: dragging(), movable: movable(), "drop-before": dropping(false), "drop-after": dropping(true) }}
      onDragOver={(e) => {
        if (!enabled() || !mayBeFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        const got = enabled() && dropped(e.dataTransfer);
        setDragging(false);
        if (!got) return;
        e.preventDefault();
        attachment.attach(...got);
      }}
      onKeyDown={(e) => {
        if (props.editing && !saving() && e.key === "Escape" && !e.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          props.onCancel();
        }
      }}
      aria-hidden={props.card.leaving() ? "true" : undefined}
      aria-busy={m().interrupt || props.pending ? "true" : undefined}
    >
      <Show when={m().interrupt}><span class="qtag">Sending</span></Show>
      <Show when={props.peers.length > 1 && !m().interrupt}>
        <button type="button" class="qgrip" aria-label="Move" aria-haspopup="menu" disabled={!movable()} onClick={(e) => {
          const { key } = props.card, first = props.peers[0], last = props.peers.at(-1)!;
          openMenu(e.currentTarget, [
            ...(first === key ? [] : [{ label: "Put first", icon: "arrowUp" as const, onSelect: () => props.onPut(first, false) }]),
            ...(last === key ? [] : [{ label: "Put last", icon: "arrowDown" as const, onSelect: () => props.onPut(last, true) }]),
          ], "top-start", { within: el.closest(".pane") });
        }}>
          <Icon name="grip" size={14} />
        </button>
      </Show>
      <Show
        when={props.editing}
        fallback={<>
          <Show when={m().attachments}>
            <span class="qatt" role="img" aria-label={files()} title={files()}>
              <Icon name="paperclip" size={11} />
              <span>{m().attachments}</span>
            </span>
          </Show>
          <p class="qtext" title={words().map((w) => typeof w === "string" ? w : w.what).join("")} onDblClick={() => !disabled() && !m().interrupt && props.onEdit()}>
            {m().text ? <Said words={words()} line /> : <span class="qatt-only">{files()}</span>}
          </p>
        </>}
      >
        <div class="qedit">
          <textarea
            ref={input}
            class="qinput"
            value={draft()}
            readOnly={saving() || (!!m().edit_id && !details())}
            onPaste={attachment.onPaste}
            rows={1}
            aria-label="Edit the queued message"
            onInput={(e) => {
              setDraft(e.currentTarget.value);
              fit();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !makesLine(e)) {
                e.preventDefault();
                void save();
              }
            }}
          />
          <div class="qedit-meta">
            <Show when={details()}>{(loaded) => (
              <Show when={kept().length || added().length}>
                <div class="attachments" role="group" aria-label="Attachments" inert={saving()}>
                  <For each={kept()}>{(i) => {
                    const file = loaded().files[i], image = file.image;
                    return <QueueTag name={file.name} preview={image?.type === "image" ? imageSrc(image) : undefined} picture
                      remove={() => setKept(l => l.filter(n => n !== i))} />;
                  }}</For>
                  <For each={added()}>{(file) => <QueueTag name={file.name} preview={file.preview} picture={file.kind === "image"}
                    remove={() => setAdded(l => l.filter(f => f !== file))} />}</For>
                </div>
              </Show>
            )}</Show>
            <span class="qedit-hint" role="status">{loadFailed() ? "Could not load attachments. Close and try again."
              : m().edit_id && !details() ? "Loading attachments…" : !m().edit_id && m().attachments ? `Keeps ${files()}` : touch ? "" : "↵ save · Esc cancel"}</span>
          </div>
        </div>
      </Show>
      <div class="qacts">
        <Show
          when={!props.editing && !m().interrupt}
          fallback={
            <Show when={props.editing}>
              <Show when={details()}>
                <span inert={saving()}>{picker.button("qbtn icon", 15)}{picker.inputs()}</span>
              </Show>
              <button type="button" class="qbtn" disabled={saving()} onClick={() => props.onCancel()}>
                Cancel
              </button>
              <button type="button" class="qbtn primary" disabled={!canSave()} onClick={() => void save()}>
                Save
              </button>
            </Show>
          }
        >
          <button type="button" class="qbtn icon" aria-label="Edit" data-tip="Edit" onClick={() => props.onEdit()} disabled={disabled()}>
            <Icon name="pencil" size={13} />
          </button>
          <Show when={props.canSend}>
            {/* A stopped chat waits for this. */}
            <button type="button" class="qbtn send-now" classList={{ icon: props.busy }} aria-label={props.busy ? "Send now" : "Send"} data-tip={props.busy ? "Send now" : undefined} onClick={() => props.onSend()} disabled={disabled()}>
              {props.busy ? <Icon name="send" size={15} /> : "Send"}
            </button>
          </Show>
          <button type="button" class="qbtn icon" aria-label="Remove" data-tip="Remove" onClick={() => props.onRemove()} disabled={disabled()}>
            <Icon name="x" size={13} />
          </button>
        </Show>
      </div>
    </div>
  );
}
