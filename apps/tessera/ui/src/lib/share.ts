// What another app shared (Android's Share menu), on its way into a chat's composer. The phone
// keeps the files (ShareTarget.kt) and hands them over one after the other, in pieces: ten large
// ones at once would be too much for it. Nothing is sent here, that stays the user's tap on Send.
import { createStore } from "solid-js/store";
import { isBigPaste } from "./clipboard";
import { MAX_FILE_BYTES, MAX_FILES, pastedTextAttachment, prepareAttachmentFiles } from "./images";
import { native } from "./native";
import { toast } from "./ui";
import { composerAttachments, draftIdentity, getDraft, isPrivatePane, prepareAttachments, setDraft } from "./workspace";

/** As the phone hands it over, once (`share_take`). */
export interface Shared {
  id: number;
  text: string;
  textCut: boolean;
  filesCut: boolean;
  files: { name: string; type: string; size: number }[];
  /** Names of files it turned down. */
  refused: string[];
}
export type Share = ReturnType<typeof openShare>;

/** Pictures the web view can show. */
export const isPicture = (type: string) => /^image\/(png|jpeg|gif|webp|bmp|avif)$/.test(type);

const listed = (names: string[]) =>
  new Intl.ListFormat("en").format(names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more files`] : names);
const endLine = (text: string) => (text && !text.endsWith("\n") ? `${text}\n` : text);
const tooMany = `Attach at most ${MAX_FILES} files at a time.`;

/** Starts reading at once, so that most of it is there when a chat is picked. */
export function openShare(shared: Shared) {
  const text = shared.text.trim() ? shared.text : "";
  const [files, setFiles] = createStore(shared.files.map((f) => ({ ...f, preview: "", gone: f.size > MAX_FILE_BYTES })));
  const large = files.filter((f) => f.gone).map((f) => f.name);
  const lost = [...shared.refused];
  let dropped = false, shown = true;

  /** One file, whole; null when it can't be had, or nobody wants it any more. */
  const read = async (i: number): Promise<File | null> => {
    if (files[i].gone) return null;
    const { name, type } = shared.files[i], parts: ArrayBuffer[] = [];
    try {
      for (;;) {
        if (dropped) return null;
        const part = await native<ArrayBuffer>("share_read", { share: shared.id, file: i });
        if (!part!.byteLength) break;
        parts.push(part!);
      }
    } catch (e) {
      (e === "too large" ? large : lost).push(name);
      setFiles(i, "gone", true);
      return null;
    }
    const file = new File(parts, name, { type, lastModified: Date.now() });
    if (shown && isPicture(type)) setFiles(i, "preview", URL.createObjectURL(file));
    return file;
  };
  const forget = () => void native("share_drop", { share: shared.id }).catch(() => {});
  let last: Promise<unknown> = Promise.resolve();
  const reads = shared.files.map((_, i) => {
    const next = last.then(() => read(i));
    last = next;
    return next;
  });
  void last.then(() => {
    if (dropped) return;
    forget();
    const left = [
      large.length && `${listed(large)} ${large.length > 1 ? "are" : "is"} larger than ${MAX_FILE_BYTES >> 20} MB.`,
      lost.length && `${listed(lost)} couldn't be read.`,
      shared.filesCut && tooMany,
      shared.textCut && "The text is too long, its end was left out.",
      !text && !files.length && !lost.length && "What was shared couldn't be read.",
    ].filter(Boolean).join(" ");
    if (left) toast({ level: "warning", message: left });
  });
  const hide = () => {
    shown = false;
    for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview);
  };

  return {
    text,
    files,
    /** Nothing of it can go into a chat. */
    empty: () => !text && files.every((f) => f.gone),
    /** Into this tile's composer, after what is there already: the text now, each file once it is read. */
    async addTo(pane: string) {
      hide();
      const key = draftIdentity(pane), prep = prepareAttachments(key), privateChat = isPrivatePane(pane);
      try {
        // Another app's text must not become a command when it is sent: one that begins like a
        // command goes in as a "Pasted text" file, as a long one does.
        const slash = text.trimStart().startsWith("/");
        if (text && (slash || isBigPaste(text)) && prep.count() < MAX_FILES) {
          const n = Math.max(0, ...composerAttachments(key).map((a) => (a.pasted === undefined ? 0 : Number(/ (\d+)\.txt$/.exec(a.name)?.[1] ?? 1)))) + 1;
          prep.append(pastedTextAttachment(text, n));
        } else if (slash) toast({ level: "warning", message: tooMany });
        // Ends its line, so that typing goes on below it and not at the end of a link.
        else if (text) setDraft(pane, endLine(getDraft(pane, key)) + endLine(text), key);
        for (const next of reads) {
          const file = await next, full = prep.count() >= MAX_FILES;
          if (file) await prepareAttachmentFiles([file], prep, privateChat, () => {});
          if (file && full) break; // Which it said.
        }
      } finally {
        prep.finish();
      }
    },
    /** Closed without a chat. */
    drop() {
      dropped = true;
      hide();
      forget();
    },
  };
}
