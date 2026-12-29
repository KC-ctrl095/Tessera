import { Dynamic } from "solid-js/web";
import { Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { abortSession, paneSettings } from "../../lib/actions";
import {
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_PRIVATE_TEXT,
  keepSize,
  pictureParts,
  pastedTextAttachment,
  type Attachment,
} from "../../lib/images";
import { onPaneAction } from "../../lib/bus";
import { insertedChunk, isBigPaste } from "../../lib/clipboard";
import { editing } from "../../lib/editing";
import { attachmentInput, attachmentPicker } from "./AttachmentInput";
import type { BoxKeys } from "./ComposerKeys";
import { otherWork, stopWords } from "./SubagentGate";
import { unreadPart } from "./Transcript";
import { kept } from "../../lib/chatState";
import { prefs } from "../../lib/prefs";
import { onDemand } from "../../lib/onDemand";
import { sendMessage, startChat, type Message, type Talk } from "../../lib/send";
import { botById, ensureLoaded, findModel, inChat, isBusy, isRoom, modelReady, noAi, pendingAsks, state, type SessionState } from "../../lib/store";
import { openSettings, openSetup, toast, toastError } from "../../lib/ui";
import { coarsePointer, makesLine, touchUi } from "../../lib/util";
import { useVoice } from "../../lib/voice-host";
import { PartError } from "../PartError";
import {
  composerAttachments,
  setComposerAttachments,
  prepareAttachments,
  attachmentsPreparing,
  flushDrafts,
  paneReplacement,
  signInGeneration,
  draftIdentity,
  getDraft,
  isPrivatePane,
  registerComposer,
  setDraft,
  stagedAttachments,
  takeStagedAttachments,
  workspace,
} from "../../lib/workspace";
import { PRIVATE_CHAT_SUMMARY } from "../NewMenu";
import { Icon, Spinner } from "../icons";
const queuePart = onDemand(() => import("./QueueCards"));
const attachmentsPart = onDemand(() => import("./ComposerAttachments"));
export const keysPart = onDemand(() => import("./ComposerKeys"));
const loadCommands = () => import("./ComposerCommands");
const editPart = onDemand(() => import("./Editing"));

/** Taller than this, the draft has wrapped (one line is 44 px, the start page's two are 58). */
const ONE_LINE = 60;

/** The app's letters are there: what is measured before that, on a slow start, is measured with others. */
const [letters, came] = createSignal(false);

export function Composer(props: { paneId: string; session?: SessionState; hero?: boolean }) {
  const text = () => getDraft(props.paneId);
  const setText = (t: string) => setDraft(props.paneId, t);
  const identity = () => draftIdentity(props.paneId);
  const atts = () => composerAttachments(identity());
  const preparing = () => attachmentsPreparing(identity());
  const setAtts = (next: Attachment[] | ((list: Attachment[]) => Attachment[])) => setComposerAttachments(draftIdentity(props.paneId), next);
  const [sending, setSending] = createSignal(false);
  const [focused, setFocused] = createSignal(false);
  const [width, setWidth] = createSignal(0);
  let ta!: HTMLTextAreaElement;
  let field!: HTMLDivElement;

  const busy = () => isBusy(props.session?.info);
  /** Its helpers and commands go on after its turn: Stop stays as long as they do, and is for them then. */
  const goesOn = createMemo(() => !busy() && !!props.session && otherWork(props.session.info).length > 0);
  const steerable = () => busy() && props.session?.info.status !== "compacting" && props.session?.info.kind !== "channel";
  const touch = touchUi();
  const hasContent = () => !!text().trim() || atts().length > 0;
  // ChatPane owns voice so it survives the first send replacing the hero.
  const voiceHost = useVoice();
  const voice = () => voiceHost.view().phase;
  /** A machine is stopped by pressing twice: for a second after Send or the end of a recording nothing takes their place, least of all what listens.
   *  (Stop and Queue stand before all other buttons, so what takes their place is the text.) */
  const lasting = (is: () => boolean) => {
    const [over, setOver] = createSignal(0);
    let was = false, until = 0, chat = "", timer: ReturnType<typeof setTimeout>;
    onCleanup(() => clearTimeout(timer));
    return createMemo(() => {
      over();
      // (Another chat came into the tile: what was pressed for the one before it isn't pressed here.)
      if (chat !== (chat = identity())) {
        was = false;
        until = 0;
      }
      if (!is() && was) {
        until = performance.now() + 1000;
        timer = setTimeout(() => setOver((n) => n + 1), 1000);
      }
      return (was = is()) || performance.now() < until - 5;
    });
  };
  const hasStop = () => busy() || goesOn();
  const hasQueue = () => steerable() && hasContent();
  /** The square of a dictation was pressed. */
  const [ending, setEnding] = createSignal(false);
  createEffect(() => { if (voice() === "idle") setEnding(false); });
  const talked = lasting(() => voiceHost.view().conversation || ending());
  /** (What was sent and hasn't arrived yet can be pressed for again, too.) */
  const hasSend = lasting(() => hasContent() || busy() || !!props.session?.pending.some((p) => !p.refused));
  /** What waits for later stays a card here; what is said now is in the chat. */
  const cards = createMemo(() => props.session?.queued.some((q) => !inChat(props.session!.info, q)));
  createEffect(() => { if (cards()) void queuePart.load(); });
  /** Someone writes, speaks or adds something here. */
  const writes = (chosen?: boolean) => void keysPart.load().then((m) => m?.writes(props.paneId, props.session, chosen));
  createEffect(() => { if (atts().length) void attachmentsPart.load(); });
  // (A file that was in the box when it came up is nothing new. What is chosen in a chat that is there the server sees itself.)
  createEffect(on(() => [identity(), atts().length, props.session ? "" : JSON.stringify(paneSettings(props.paneId))] as const, ([box, files, set], had) => {
    if (had?.[0] === box && files > had[1]) writes();
    else if (had?.[0] === box && set !== had[2]) writes(true);
  }));
  /** The sent message that is being changed here. */
  const edit = () => editing(identity());
  createEffect(() => { if (edit()) void editPart.load(); });
  // Stopped here to say something else: what waited for the end of the turn is in the message box again, if
  // that is empty. Not when the chat goes on at once with what was said meanwhile.
  let stopped: string | undefined, over = 0;
  createEffect(on(() => busy(), (now) => {
    const s = props.session, back = !now && !!s && stopped === s.info.id;
    over = Date.now();
    stopped = undefined;
    if (back) setTimeout(() => {
      const q = !busy() && props.session?.info.id === s.info.id && s.queued[0];
      if (q) void unreadPart.load().then((part) => part?.takeBack(s, props.paneId, q, true)).catch(() => { /* it stays a card */ });
    }, 300);
  }, { defer: true }));
  const stop = () => {
    const { id } = props.session!.info;
    if (busy()) void abortSession(stopped = id, "turn");
    // (Pressed once more for the turn, just as that was over, it isn't meant for these.)
    else if (Date.now() - over > 1000) void abortSession(id, "all");
  };
  onCleanup(onPaneAction(props.paneId, (a) => (a === "stop" && busy() ? (stop(), true) : undefined)));
  /** Pressed without a network. */
  const stopWaits = () => [kept()[props.session?.info.id ?? ""]].find((w) => w?.startsWith("Stop"));
  const model = () => findModel(paneSettings(props.paneId).model);
  /** Escape, the arrows, "/" and "@", once the box had the cursor. */
  const [extra, setExtra] = createSignal<BoxKeys>();
  const firstFocus = () => void keysPart.load().then((m) => m && !extra() && setExtra(() => m.boxKeys({
    el: () => ta, text, paneId: props.paneId, priv, session: () => props.session, busy, stop, unedit: () => !!edit() && (editPart.get()?.endEditing(props.paneId), true), submit: () => void submit(),
    write: (t) => {
      setText(t);
      ta.setSelectionRange(t.length, t.length);
      ta.scrollTop = ta.scrollHeight;
      // (Words that look like a command or a name are what was said, not the start of one.)
      extra()?.quiet();
    },
  })));

  onMount(() => {
    const off = registerComposer(
      props.paneId,
      () => ta?.focus({ preventScroll: true }),
      // Typing over the tile with nothing focused: the key lands here, at the caret.
      (t) => {
        if (!ta || voice() !== "idle") return;
        ta.focus({ preventScroll: true });
        ta.setRangeText(t, ta.selectionStart, ta.selectionEnd, "end");
        setText(ta.value);
      },
      () => document.activeElement === ta,
    );
    onCleanup(off);
    resize();
    // The tile or the on-screen keyboard changing size moves the line breaks and the limit.
    setWidth(field.clientWidth);
    const tile = field.closest(".pane"), hero = props.hero && field.closest<HTMLElement>(".hero");
    let high = tile?.clientHeight;
    const ro = new ResizeObserver(() => {
      const wide = width() !== setWidth(field.clientWidth);
      if (high !== (high = tile?.clientHeight) || wide) resize();
      if (!hero) return;
      // A new chat: what stands around the box gives way to it, so that it is in view with its button (chat.css).
      // (A new Tessera's line under it takes no room there. It goes where the tile has none for it.)
      const inner = hero.firstElementChild!, line = inner.querySelector<HTMLElement>(".hero-next");
      delete hero.dataset.full;
      if (line) line.hidden = true;
      for (let i = 0; i < 2 && inner.scrollHeight > inner.clientHeight + 1; i++) hero.dataset.full = `${i}`;
      if (line) {
        line.hidden = false;
        line.hidden = line.getBoundingClientRect().bottom > hero.getBoundingClientRect().bottom;
      }
      hero.scrollTop = hero.scrollHeight;
    });
    for (const el of [field, tile, hero && field.closest(".composer")]) if (el) ro.observe(el);
    const vv = window.visualViewport;
    const onVv = resize;
    vv?.addEventListener("resize", onVv);
    onCleanup(() => {
      ro.disconnect();
      vv?.removeEventListener("resize", onVv);
    });
  });

  /**
   * Grow with the text, up to 40% of what's visible (the on-screen keyboard
   * included) and not half of the tile, then scroll inside. Commit both heights
   * in the same frame.
   */
  let sized = "", most = false;
  const resize = () => {
    if (!ta || !field) return;
    sized = ta.value;
    const view = window.visualViewport?.height ?? window.innerHeight;
    const max = Math.max(96, Math.round(Math.min(view * 0.4, (field.closest(".pane")?.clientHeight ?? view) * 0.45)));
    const top = ta.scrollTop;
    // A draft that needs a second line gets the full width of its tile (the
    // buttons move under it, see `.composer[data-tall]`). It stays that way until
    // the draft is empty, so the layout never flips back and forth while typing.
    const box = field.closest<HTMLElement>(".composer");
    if (box && !ta.value) delete box.dataset.tall;
    ta.style.height = "0px";
    let need = ta.scrollHeight;
    if (box && ta.value && box.dataset.tall == null && need > ONE_LINE) {
      box.dataset.tall = "";
      need = ta.scrollHeight;
    }
    const h = Math.min(need, max);
    most = need > max;
    ta.style.height = `${h}px`;
    ta.style.overflowY = most ? "auto" : "hidden";
    ta.scrollTop = most ? top : 0;
    const height = `${h}px`;
    if (field.style.height !== height) field.style.height = height;
  };
  // Attachments handed over with a draft (a rewound message's images).
  createEffect(() => {
    if (!stagedAttachments(props.paneId).length) return;
    const staged = untrack(() => takeStagedAttachments(props.paneId));
    setAtts((l) => [...l, ...staged].slice(0, MAX_FILES));
  });
  createEffect(on(text, () => {
    // What is written on at the end never needs less room. While it has enough nothing is measured: for that the box gives
    // its height away for a moment, and everything around it is laid out three times for a letter.
    if (ta && sized && ta.value.startsWith(sized) && (most || ta.scrollHeight <= ta.clientHeight)) sized = ta.value;
    else resize();
  }));
  // (In the next picture: by then the page has the new size.)
  createEffect(on(() => prefs.fontSize, () => requestAnimationFrame(resize), { defer: true }));

  const info = () => props.session?.info;
  const priv = () => isPrivatePane(props.paneId);
  /**
   * A big paste as a "Pasted text" attachment, sent as a text file the agent
   * reads in full. False when it can't be one (then it is pasted as text).
   */
  const addPastedText = (text: string): boolean => {
    if (atts().length >= MAX_FILES) return false;
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > (priv() ? MAX_PRIVATE_TEXT : MAX_FILE_BYTES)) return false;
    const n = Math.max(0, ...atts().map((a) => (a.pasted === undefined ? 0 : Number(/ (\d+)\.txt$/.exec(a.name)?.[1] ?? 1)))) + 1;
    setAtts((l) => [...l, pastedTextAttachment(text, n)]);
    return true;
  };
  const removeAtt = (a: Attachment) => {
    setAtts((l) => l.filter((x) => x.id !== a.id));
  };
  /** Put a "Pasted text" back into the message, at the caret. */
  const expandPasted = (a: Attachment) => {
    removeAtt(a);
    const t = a.pasted ?? "";
    const at = ta?.selectionStart ?? text().length;
    const end = ta?.selectionEnd ?? at;
    const cur = text();
    setText(cur.slice(0, at) + t + cur.slice(end));
    queueMicrotask(() => {
      ta?.focus();
      ta?.setSelectionRange(at + t.length, at + t.length);
    });
  };
  // New servers can offer an explicit one-tap engine choice while voice is off.
  const showMic = () => (state.server?.voice_engine || state.server?.voice) && !voiceHost.view().conversation
    && (voice() === "idle" || voice() === "starting" || voice() === "listening");
  const showTalk = () => !!state.server?.voice_engine && state.server.voice_talk !== false;
  const startVoice = (conversation = false) => (writes(), voiceHost.start(conversation, [ta?.selectionStart ?? text().length, ta?.selectionEnd ?? text().length]));
  let pressedAt = 0;
  let releasePending = false;
  let beganDictation = false;
  let began = 0;
  const endDictation = () => { setEnding(voice() !== "idle"); voiceHost.finish(prefs.voiceAutoSend); };
  const micDown = (e: PointerEvent & { currentTarget: HTMLButtonElement }) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    pressedAt = Date.now(); releasePending = false;
    beganDictation = voice() === "idle";
    if (!beganDictation) return;
    began = pressedAt;
    void startVoice().then(() => { if (releasePending) voiceHost.finish(true); });
  };
  const micUp = () => {
    if (!pressedAt) return;
    const held = Date.now() - pressedAt > 350; pressedAt = 0;
    if (held) { releasePending = true; voiceHost.finish(true); }
    // (The second press of a double click begins nothing anew, and ends nothing.)
    else if (!beganDictation && Date.now() - began > 600) endDictation();
  };

  /** Off it goes, into the chat: what happens to it from there is shown there (lib/send.ts). Only a talk waits for that. */
  const submit = async (forced?: "follow_up", fromVoice = false, listening?: boolean, talk?: Talk) => {
    // What a name in it is for goes with it.
    if (/(^|[\s(])@/.test(text())) await keysPart.load();
    if (!fromVoice && voice() !== "idle") {
      if (voice() === "listening") voiceHost.finish(false);
      else voiceHost.stop();
      return;
    }
    if (preparing() || sending() || !hasContent()) return;
    const paneId = props.paneId, origin = workspace.panes[paneId], key = identity(), chat = JSON.parse(key)[2];
    const generation = signInGeneration(), revision = origin && paneReplacement(origin);
    const raw = text(), trimmed = raw.trim(), files = atts();
    const changes = edit(), slash = !changes && !listening && !files.length && trimmed.startsWith("/") && !/^\/\S*\//.test(trimmed);
    const command = slash ? /^\/(queue|steer)(?:\s+([\s\S]*))?$/i.exec(trimmed) : null;
    try {
      if (command && !command[2]?.trim()) {
        toast({ level: "info", message: `Use /${command[1].toLowerCase()} followed by your message.` });
        setText("");
        return;
      }
      // Its place is in the chat: until that is here the words stay in the box.
      if ((slash && !command) || (chat && !props.session)) {
        setSending(true);
        if (chat && !props.session) await ensureLoaded(chat);
        const run = slash && !command && (await loadCommands()).runSlash;
        if (workspace.panes[paneId] !== origin || generation !== signInGeneration() ||
            (origin && paneReplacement(origin) !== revision) || key !== identity() || raw !== text()) return;
        if (run && await run(trimmed, paneId, props.session, priv())) {
          if (generation === signInGeneration() && getDraft(paneId, key) === raw) setDraft(paneId, "", key);
          return;
        }
        if (key !== identity() || raw !== text() || preparing() || atts().length !== files.length) return;
      }
      let edits: Message["edits"];
      if (changes) {
        setSending(true);
        edits = await (await editPart.load())!.filesToo(chat, changes, paneId);
        if (!edits || generation !== signInGeneration() || key !== identity() || raw !== text() || edit() !== changes) return;
      }
      // The words stay in the box until something can answer them.
      if (!chat && noAi() && !modelReady(paneSettings(paneId).model)) return openSetup();
      files.forEach(keepSize);
      const message: Message = {
        content: files.filter(a => a.kind === "image").flatMap(pictureParts),
        files: files.filter(a => a.kind === "file" && !a.kept).map(a => ({ name: a.name, mime: a.mime, data: a.data })),
        delivery: command?.[1].toLowerCase() === "queue" ? "follow_up" : forced ?? "steer",
        voice: listening, paneId, edits,
      };
      const named = !priv() && keysPart.get()?.namedIn(raw);
      if (trimmed) message.content.push({ type: "text", text: command?.[2]?.trim() ?? raw.replace(/\s+$/, "").replace(/^\n+/, "") });
      // (A command is one only as the last thing said.)
      message.content.push(...files.flatMap(a => a.kept ? [{ type: "text" as const, text: a.kept }] : []));
      if (named) message.content.splice(slash && !command ? -1 : message.content.length, 0, named);
      const focus = !voiceHost.view().conversation && document.activeElement === ta;
      setText("");
      try { flushDrafts(); } catch (e) { setText(raw); throw e; }
      if (files.length) setAtts([]);
      // What was in the box before is there again.
      if (changes) editPart.get()!.endEditing(paneId, key);
      await (chat ? sendMessage(chat, message, talk) : startChat(paneId, message, talk, focus));
    } catch (e) {
      if (fromVoice) throw e;
      if (generation === signInGeneration()) toastError(e, "Message not sent");
    } finally {
      setSending(false);
    }
  };
  onCleanup(voiceHost.bindSend(async (words, conversation, talk) => {
    if (preparing() || sending()) {
      if (!text()) setText(words);
      throw new Error("Wait for the current message before sending voice.");
    }
    setText(words); await submit(undefined, true, conversation || undefined, talk);
  }));

  const onKeyDown = (e: KeyboardEvent) => {
    if (voice() === "idle" && extra()?.key(e)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    // Its own text all in view, the page keys are for the chat (which hears them as its own, lib/follow.ts).
    const page = /^Page(Up|Down)$/.test(e.key) && !mod && !e.altKey && !e.shiftKey && ta.scrollHeight <= ta.clientHeight + 1 && ta.closest(".chat")?.querySelector(".transcript");
    if (page) {
      e.preventDefault();
      page.dispatchEvent(new KeyboardEvent("keydown", { key: e.key }));
      page.scrollBy(0, page.clientHeight * (e.key === "PageUp" ? -0.9 : 0.9));
      return;
    }
    if (mod && !e.altKey && (e.key === "Enter" || (e.code === "KeyQ" && !e.shiftKey)) && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      if (hasContent()) void submit(e.shiftKey || e.code === "KeyQ" ? "follow_up" : undefined);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      // Alt+Enter is always "new tile": let it reach the global shortcut.
      if (e.altKey) return;
      if (makesLine(e)) return;
      e.preventDefault();
      void submit();
    }
  };

  /** Text a paste held after all, at the caret (as typed: the box keeps its undo history). */
  const pasteText = (t: string) => {
    if (!t || !ta || (isBigPaste(t) && addPastedText(t))) return;
    ta.focus({ preventScroll: true });
    if (!document.execCommand("insertText", false, t)) ta.setRangeText(t, ta.selectionStart, ta.selectionEnd, "end");
    setText(ta.value);
  };

  const onInput = (e: InputEvent & { currentTarget: HTMLTextAreaElement }) => {
    writes();
    const el = e.currentTarget;
    // A keyboard's clipboard (Android) commits a big paste as typing: make it an attachment too.
    const chunk = e.inputType !== "insertCompositionText" ? insertedChunk(text(), el.value) : null;
    if (chunk && addPastedText(chunk.text)) {
      const rest = el.value.slice(0, chunk.start) + el.value.slice(chunk.start + chunk.text.length);
      el.value = rest;
      el.setSelectionRange(chunk.start, chunk.start);
      setText(rest);
    } else setText(el.value);
  };

  const draftBot = () => {
    const c = workspace.panes[props.paneId]?.content;
    return c?.type === "chat" && !c.sessionId ? botById(c.draft?.botId) : undefined;
  };
  const bot = () => (info()?.kind === "channel" ? undefined : botById(info()?.bot_id)) ?? draftBot();
  /** What the empty box says, the longest way first. */
  const invites = (): string[] => {
    const i = info();
    if (extra()?.armed()) return ["Esc again to stop"];
    if (pendingAsks(i?.id).some((b) => b.session_id === i!.id && /^c/.test(b.ask!.input.type) && !/^(url|local)$/.test(b.content.type))) return ["Or write your own answer", "Or write…"];
    if (i && isRoom(i)) return [busy() ? "Add to the conversation…" : `Message #${i.title || "channel"}`];
    // (A name that was cut short brings its own dots.)
    if (bot()) return [`Message ${bot()!.name.replace(/[.…\s]+$/, "")}…`];
    if (isPrivatePane(props.paneId)) return ["Private message…"];
    return props.hero ? ["Ask anything, or describe a task…", "Ask anything…"] : ["Message Tessera…"];
  };
  /** The one that fits: with the cursor in the box, a browser cuts words off without dots. */
  const placeholder = createMemo(() => {
    const ways = [...invites(), "Message…"], room = width() - 12, ours = letters();
    if (room < 0) return "";
    const css = getComputedStyle(ta), pen = document.createElement("canvas").getContext("2d")!;
    pen.font = `${css.fontSize} ${css.fontFamily}`;
    // (WebKit tells of no letters that came, and says they are there when they aren't. This it answers when they are.)
    if (!ours) document.fonts.load(pen.font).then((faces) => faces.length && came(true), () => {});
    return ways.find((w) => pen.measureText(w).width <= room) ?? "";
  });

  const attachment = attachmentInput({
    prepare: () => prepareAttachments(identity()), privateChat: priv, textarea: () => ta, pasteKey: identity, bigPaste: addPastedText,
    pasteText: (t) => { if (ta.isConnected) pasteText(t); },
  });
  const picker = attachmentPicker({ touch, privateChat: priv, add: attachment.addFiles });
  const micButton = () => (
    <button
      type="button"
      class="icon-btn comp-btn mic-btn"
      classList={{ on: voice() === "listening" || voice() === "starting" }}
      aria-label={voice() === "idle" ? "Voice input" : "Finish recording"}
      aria-pressed={voice() !== "idle"}
      disabled={talked() && voice() === "idle"}
      data-tip={voice() === "idle" ? "Tap to dictate · hold to send" : "Finish dictation"}
      onPointerDown={micDown}
      onPointerUp={micUp}
      onPointerCancel={() => { pressedAt = 0; voiceHost.stop(); }}
      onClick={(e) => {
        if (releasePending) { releasePending = false; return; }
        if (e.detail === 0 && voice() === "idle") void startVoice();
        else if (e.detail === 0 && voice() === "listening") endDictation();
      }}
    >
      <Show when={voice() === "starting"} fallback={<Icon name={voice() === "listening" ? "stop" : "mic"} size={18} />}>
        <Spinner size={16} />
      </Show>
    </button>
  );

  return (
    <div class="composer-wrap" classList={{ "in-hero": !!props.hero }} data-pop-floor={props.hero ? undefined : ""}>
      <Show when={priv()}><p class="private-where">{PRIVATE_CHAT_SUMMARY}</p></Show>
      <Show when={cards()}>
        <Show when={queuePart.get()}>{queue => <Dynamic component={queue().QueueCards} session={props.session!} />}</Show>
        <Show when={queuePart.error()}><PartError error={queuePart.error()} retry={queuePart.retry} /></Show>
      </Show>
      <div
        class="composer"
        classList={{ focused: focused(), filled: !!text() || atts().length > 0, busy: busy(), recording: voice() !== "idle", conversation: voice() !== "idle" && voiceHost.view().conversation, stack: hasStop() && hasQueue() && voice() === "idle" }}
        onClick={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("comp-row")) ta.focus();
        }}
      >
        <Show when={props.session && edit() && editPart.get()}>{part =>
          <Dynamic component={part().Editing} session={props.session!} paneId={props.paneId} busy={busy()} />
        }</Show>
        <Show when={atts().length}>
          <Show when={attachmentsPart.get()}>{part => (
            <Dynamic component={part().ComposerAttachments} files={atts()} remove={removeAtt} expand={expandPasted}
              visionWarning={model() && !model()!.vision && atts().some(a => a.kind === "image") ? model()!.name : undefined} />
          )}</Show>
          <Show when={attachmentsPart.error()}><PartError error={attachmentsPart.error()} retry={attachmentsPart.retry} /></Show>
        </Show>
        <Show when={voice() !== "idle" || voiceHost.view().note}>
          <Show when={voiceHost.status} fallback={<div class="voice-status" data-phase={voice()}><div class="voice-status-row">
            <span class="voice-label" role="status">{voiceHost.view().note}</span>
            <button type="button" class="btn btn-sm btn-ghost" aria-label={voiceHost.view().conversation ? "End voice conversation" : "Cancel dictation"} onClick={voiceHost.stop}>{voiceHost.view().conversation ? "End" : "Cancel"}</button>
          </div></div>}>
            {(Status) => <Dynamic component={Status()} />}
          </Show>
        </Show>
        <div class="comp-row" hidden={voiceHost.view().conversation}>
          <Show when={voice() === "idle"}>{picker.button("icon-btn comp-btn")}</Show>
          <Show when={voiceHost.error()}><PartError error={voiceHost.error()} retry={() => startVoice()} /></Show>
          <div class="comp-field" ref={field}>
            {extra()?.Marks()}
            <textarea
              ref={ta}
              rows={1}
              value={text()}
              placeholder={placeholder()}
              aria-label="Message"
              spellcheck={!text().includes("```")}
              enterkeyhint={coarsePointer() ? "enter" : "send"}
              onInput={onInput}
              onKeyDown={onKeyDown}
              onPaste={attachment.onPaste}
              onFocus={() => { setFocused(true); firstFocus(); }}
              onBlur={() => setFocused(false)}
            />
          </div>
          <Show when={props.hero && voice() === "idle" && !touch}>
            <span class="composer-hint">
              <kbd>↵</kbd> send <kbd>⇧↵</kbd> new line <kbd>/</kbd> commands
            </span>
          </Show>
          <div class="comp-actions">
            {turnButtons()}
            <Show when={showMic()}>{micButton()}</Show>
            {sendButton()}
          </div>
        </div>
        {picker.inputs()}

        {extra()?.List()}
      </div>
    </div>
  );

  /** For as long as the agent works. Whatever comes or goes here, no other button moves. */
  function turnButtons() {
    return (
      <>
        <Show when={hasQueue() && !edit() && voice() === "idle"}>
          <button type="button" class="icon-btn comp-btn" aria-label="Queue after this turn" data-tip="Queue after this turn"
            disabled={sending() || preparing()} onClick={() => void submit("follow_up")}>
            <Icon name="clock" size={16} />
          </button>
        </Show>
        <Show when={hasStop() && voice() === "idle"}>
          <button type="button" class="send-btn stop" disabled={!!stopWaits()} aria-label={stopWaits() ?? (goesOn() ? stopWords(props.session!.info) : "Stop")} data-tip={stopWaits() ?? (goesOn() || !state.server?.scoped_stop ? stopWords(props.session!.info) : "Stop the agent")} onClick={stop}>
            <Icon name="stop" size={14} />
          </button>
        </Show>
      </>
    );
  }

  /** Send never leaves the right end, but for a talk: that has its End alone. */
  function sendButton() {
    return (
      <Show when={!voiceHost.view().conversation}>
        <Show when={hasSend() || voice() !== "idle" || talked() || !showTalk()} fallback={
          <button type="button" class="send-btn voice-call" aria-label="Start voice conversation" data-tip="Talk and hear the answer" disabled={sending()} onClick={() => void startVoice(true)}>
            <Icon name="waveform" size={18} />
          </button>
        }>
          <button
            type="button"
            class="send-btn"
            aria-label="Send"
            data-tip="Send"
            disabled={!hasContent() || voice() !== "idle" || sending() || preparing()}
            onClick={() => void submit()}
          >
            <Show when={sending()} fallback={<Icon name="arrowUp" size={18} stroke={2.2} />}>
              <Spinner size={16} />
            </Show>
          </button>
        </Show>
      </Show>
    );
  }
}

// Settings stays the only place to set voice up; exported for the palette.
export const openVoiceSettings = () => openSettings("voice");
