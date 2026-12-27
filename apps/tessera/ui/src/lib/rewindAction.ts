// Going back to before a message of one's own: "Edit" in its menu, sending what was changed, and what the rewind dialog
// confirms. Loads with those.
import { batch, createEffect, createRoot } from "solid-js";
import { unwrap } from "solid-js/store";
import type { ContentPart } from "../proto/ContentPart";
import type { RewindResult } from "../proto/RewindResult";
import { keep } from "../components/chat/ComposerAt";
import { editing, setEditing, stillThere, type Editing } from "./editing";
import { blobBase64 } from "./files";
import { humanBytes, typedText, type Attachment } from "./images";
import { take } from "./mediaStore";
import { namesOf } from "./named";
import { REWIND_WAITS, rewindBlocked } from "./rewind";
import { messageAttachments } from "./sentAttachments";
import { api, applyRewind, beginLocalRewind, call, cancelLocalRewind, rewindFadeMs, setState, state, upsertSession, type PendingSend } from "./store";
import { setRewindDialog, toast, toastError, type RewindSpec } from "./ui";
import { basename, plural, reducedMotion } from "./util";
import { composerAttachments, draftIdentity, draftsOf, focusComposer, getDraft, openSession, paneSession, paneShowing, setComposerAttachments, setDraft, stageAttachments } from "./workspace";
import { historyTo } from "./history";
export const fileChanges = (r: RewindResult) => r.restored.length + r.deleted.length;

const paneOf = (spec: RewindSpec) => spec.paneId && paneSession(spec.paneId)?.info.id === spec.sessionId ? spec.paneId : paneShowing(spec.sessionId);
/** The words of the user's message at `seq`, and what was sent with them: of a picture that is not here yet its place (`told`). */
function messageAt(sessionId: string, seq: number) {
  const e = state.sessions[sessionId]?.entries.find((e) => e.seq === seq && e.kind === "user");
  // (An entry's parts are never changed in place.)
  const content: ContentPart[] = e?.kind === "user" ? unwrap(e.content) : [];
  return e && { ts: e.ts, text: typedText(content).replace(/\s+$/, ""), files: messageAttachments(content), names: namesOf(content) };
}

/** A picture that comes after its message, once `blob` is here. Where it can't come its place says so, and so does the message if it is sent like that. `strict`: only when there is no such picture. */
async function filled(a: Attachment, blob: Promise<Blob | null>, strict?: boolean): Promise<Attachment> {
  try {
    const data = await blobBase64((await blob)!);
    return { ...a, told: undefined, data, preview: `data:${a.mime};base64,${data}` };
  } catch (e) {
    if (strict && (e as { code?: string }).code !== "not_found") throw e;
    return { ...a, told: undefined, lost: true, kind: "file", kept: `[Attached image: ${a.name} · ${humanBytes(a.size)}]\n(Couldn't be loaded)` };
  }
}

/** Pictures on their way into a message box, by their place there. */
const coming = new Set<string>();
/** What stands in this box and is not here yet comes, each by itself and as long as its place is there: the X, Escape and "Edit" on another message take that away. */
function bring(box: string) {
  for (const a of composerAttachments(box)) {
    if (!a.told || coming.has(a.id)) continue;
    // (The box goes on under another name when its chat moves to another tile.)
    const at = () => draftsOf().find((key) => composerAttachments(key).some((x) => x.id === a.id));
    const got = take(a.told, { rank: 2, max: Infinity });
    coming.add(a.id);
    createRoot((end) => {
      createEffect(() => at() || got.stop());
      void filled(a, got.blob).then((now) => {
        end();
        coming.delete(a.id);
        const key = at();
        if (key) setComposerAttachments(key, (all) => all.map((x) => (x.id === a.id ? now : x)));
      });
    });
  }
}

// ── Edit ─────────────────────────────────────────────────────────────────

/** The files that were in a message box before, as long as the app is open: by what is being changed, which goes along when the box gets another name. */
const filesBefore = new WeakMap<Editing, Attachment[]>();

/** "Edit" on a message of one's own: its words and files are in the message box. Nothing else happens before Send. */
export async function editMessage(spec: RewindSpec): Promise<void> {
  try {
    await historyTo(spec.sessionId, spec.seq);
  } catch (e) {
    return toastError(e, "Couldn't open the message");
  }
  const m = messageAt(spec.sessionId, spec.seq), pane = paneOf(spec);
  if (!pane || !m) return;
  // What an "@name" in it stands for goes with it again.
  keep(m.names);
  putIn(pane, { seq: spec.seq, ts: m.ts }, m.text, m.files);
}

/** A changed message that has not left yet comes back to be changed again. */
export function putIn(pane: string, of: Pick<Editing, "seq" | "ts">, text: string, files: Attachment[]) {
  const box = draftIdentity(pane), was = editing(box), had = composerAttachments(box);
  batch(() => {
    setEditing(box, { seq: of.seq, ts: of.ts, before: was ? was.before : getDraft(pane) });
    // Another message was being changed: the X still leads back to what was there before that one.
    if (!was) filesBefore.set(unwrap(editing(box)!), had);
    setDraft(pane, text);
    setComposerAttachments(box, files);
  });
  bring(box);
  focusComposer(pane);
}

/** The app was opened anew: the words are there, the files of the message have to come once more. */
export function filesAgain(sessionId: string, box: string, e: Editing) {
  if (!filesBefore.has(unwrap(e))) {
    filesBefore.set(unwrap(e), []);
    setComposerAttachments(box, (all) => [...all, ...(messageAt(sessionId, e.seq)?.files ?? [])]);
  }
  bring(box);
}

/** The message box is as it was before "Edit" (the X, Escape, and once the message is sent). */
export function endEditing(pane: string, box = draftIdentity(pane)) {
  const e = editing(box);
  if (!e) return;
  const { before } = e, had = filesBefore.get(unwrap(e)) ?? [];
  batch(() => {
    setEditing(box);
    setDraft(pane, before, box);
    setComposerAttachments(box, had);
  });
}

/** It went meanwhile (on another device): what is written stays, as a new message. */
export function editingNothing(pane: string, box: string) {
  const { before } = editing(box)!, text = getDraft(pane, box);
  setEditing(box);
  if (before.trim()) setDraft(pane, text.trim() ? `${text}\n\n${before}` : before, box);
}

/** At Send, before anything goes: where the agent changed files since, what becomes of them. Undefined: rather not. */
export async function filesToo(sessionId: string, e: Editing, paneId: string): Promise<PendingSend["edits"]> {
  const { seq, ts } = e, go = (files: boolean) => ({ seq, ts, files });
  // (Without a connection they stay as they are. So they do where an older server doesn't look while the agent works.)
  if (state.conn.state !== "connected" || (!state.server?.edits_messages && rewindBlocked(state.sessions[sessionId]?.info))) return go(false);
  const look = await api.rewind(sessionId, Math.max(0, seq - 1), { files: true, conversation: true, dryRun: true });
  if (!fileChanges(look)) return go(false);
  return new Promise((then) => setRewindDialog({ sessionId, seq, paneId, look, answer: (files) => then(files === undefined ? undefined : go(files)) }));
}

/** Hand a changed message to the server (lib/outbox.ts): the chat goes back to before it and it goes out, or neither. */
export async function sendEdited(sessionId: string, p: PendingSend, guard?: () => void): Promise<void> {
  const { seq, ts, files } = p.edits!, there = () => stillThere(state.sessions[sessionId], { seq, ts });
  const fade = (on: boolean) => state.sessions[sessionId] && setState("sessions", sessionId, "rewind", on ? { from: seq - 1, local: false } : null);
  let res: RewindResult | undefined;
  // (A goal is set, not said.)
  const goal = /^\/goal\s+(\S[\s\S]*)/i.exec(typedText(p.content))?.[1];
  if (there()) fade(true);
  try {
    if (state.server?.edits_messages && !goal) res = await call<RewindResult>({
      method: "edit_message", params: { session_id: sessionId, seq, ts, content: p.content, attachments: p.files, voice: p.voice, client_id: p.id, files },
    }, guard);
    else {
      // That and an older server take two steps. The first may have been done when no answer came.
      if (there()) {
        if (rewindBlocked(state.sessions[sessionId]?.info)) {
          await api.abort(sessionId);
          throw Object.assign(new Error(REWIND_WAITS), { code: "busy" });
        }
        res = await api.rewind(sessionId, seq - 1, { files, conversation: true });
      }
      if (goal) upsertSession(await api.setGoal(sessionId, goal, p.id));
      else await api.send(sessionId, p.content, "steer", p.files, p.voice, p.id, guard);
    }
  } catch (e) {
    fade(false);
    throw e;
  }
  if (res) await announce(res, files);
}

// ── the dialog of /rewind ────────────────────────────────────────────────

/**
 * Rewind for real, as chosen in the dialog. `fadeFrom` is where the preview
 * said the cut goes: the rows after it fade out while the server works.
 * Closes the dialog on success; throws (with everything left as it was) on failure.
 */
export async function confirmRewind(spec: RewindSpec, o: { files: boolean; conversation: boolean; fadeFrom: number }): Promise<void> {
  const { sessionId, seq } = spec;
  await historyTo(sessionId, seq);
  // Kept before the entry leaves the store, with its pictures.
  const message = o.conversation ? messageAt(sessionId, seq) : undefined;
  const files = await Promise.all((message?.files ?? []).map((a) => (a.told ? filled(a, take(a.told, { rank: 2, max: Infinity, check: () => {} }).blob, true) : a)));
  const started = performance.now();
  if (o.conversation) beginLocalRewind(sessionId, o.fadeFrom);
  let res: RewindResult;
  try {
    res = await api.rewind(sessionId, Math.max(0, seq - 1), { files: o.files, conversation: o.conversation });
  } catch (e) {
    cancelLocalRewind(sessionId);
    throw e;
  }
  // Let the rows finish fading before they go.
  const left = rewindFadeMs() - (performance.now() - started);
  if (o.conversation && left > 0 && !reducedMotion()) await new Promise((r) => setTimeout(r, left));
  upsertSession(res.session);
  if (o.conversation) applyRewind(sessionId, res.to_seq);
  setRewindDialog(null);
  if (message) restoreMessage(spec, message.text, files);
  await announce(res, o.files);
}

/** Put the rewound message back in the composer (before anything already typed there). */
function restoreMessage(spec: RewindSpec, text: string, files: Attachment[]) {
  const pane = paneOf(spec);
  if (!pane) return;
  const draft = getDraft(pane);
  setDraft(pane, draft.trim() && draft.trim() !== text.trim() ? `${text}\n\n${draft}` : text);
  stageAttachments(pane, files);
  focusComposer(pane);
}

/** What became of the rest, in one line, and the way to it. */
async function announce(res: RewindResult, files: boolean) {
  const parts: string[] = [];
  if (files) {
    if (res.restored.length) parts.push(`${plural(res.restored.length, "file", "files")} restored`);
    if (res.deleted.length) parts.push(`${plural(res.deleted.length, "new file", "new files")} removed`);
  }
  // Shown as undone before, and then it wasn't (rewind.rs `CHANGED_MEANWHILE`). The others were named in the question.
  const left = res.skipped.filter((s) => /^(changed meanwhile|could not)\b/.test(s.reason));
  if (left.length) parts.unshift(`${left.length > 1 ? `${left.length} files stay as they are` : `${basename(left[0].path)} stays as it is`}: ${[...new Set(left.map((s) => s.reason))].join(", ")}`);
  let { branch } = res;
  // (An older server leaves the chat as it was in the list.)
  if (branch && !branch.archived) branch = await api.updateSession(branch.id, { archived: true });
  if (branch) upsertSession(branch);
  // Nothing to say when only the message itself went.
  const kept = !!branch && res.removed_entries > 1 && branch.id;
  if (kept) parts.push(`${parts.length ? "the" : "The"} earlier version is in the archive`);
  if (parts.length) toast({
    level: left.length ? "warning" : "success",
    message: parts.join(" · "),
    timeout: kept || left.length ? 12000 : 5000,
    action: kept ? { label: "Open", run: () => openSession(kept, { beside: true }) } : undefined,
  });
}
