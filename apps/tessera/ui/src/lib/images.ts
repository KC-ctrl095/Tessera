import type { ContentPart } from "../proto/ContentPart";
import type { PictureRef } from "../proto/PictureRef";

export const MAX_IMAGE_SIDE = 2048;

export interface Attachment {
  id: string;
  /** Images go in the message as image parts; other files are sent as attachments. */
  kind: "image" | "file";
  name: string;
  mime: string;
  /** Base64 without the data: prefix. */
  data: string;
  /** Object URL / data URL for previews (images, and a still of a video). */
  preview: string;
  width: number;
  height: number;
  /** Bytes (of the original file). */
  size: number;
  /** How long a video or a recording is. */
  seconds?: number;
  /** A big paste turned into a file: its text, for the preview and to put it back in the message. */
  pasted?: string;
  /** Came with a message that is being changed and is on the server already: the message's own part about it. */
  kept?: string;
  /** A picture of such a message that is not here yet: where it is. It isn't sent before it came or was taken out (./rewindAction.ts). */
  told?: PictureRef;
  /** That one couldn't come. */
  lost?: boolean;
}

/** Limits shared with the server (see `attach()` in the engine). */
export const MAX_FILE_BYTES = 25 << 20;
export const MAX_FILES = 10;
/** Private chats keep attachments in memory: text files up to this size. */
export const MAX_PRIVATE_TEXT = 256 << 10;

const TEXT_EXT =
  /\.(txt|md|markdown|rst|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|env|log|xml|html?|css|scss|js|mjs|cjs|jsx|ts|tsx|rs|py|rb|go|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|lua|pl|r|dart|vue|svelte|diff|patch|tex|srt|vtt)$/i;

/** Plain text we can send even to a private chat. */
export const isTextFile = (f: { name: string; mime: string }) =>
  /^text\//.test(f.mime) || /^application\/(json|xml|x-yaml|yaml|toml|javascript|x-sh)/.test(f.mime) || TEXT_EXT.test(f.name);

export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

/** Decode/encode only when the reader actually attaches a file. */
export const fileToAttachment = (file: File, maxSide = MAX_IMAGE_SIDE): Promise<Attachment> => import("./imageAttachment").then((m) => m.fileToAttachment(file, maxSide));

export interface AttachmentPreparation {
  count: () => number;
  append: (file: Attachment) => void;
  finish: () => void;
}

export const prepareAttachmentFiles = (...args: Parameters<typeof import("./imageAttachment").prepareAttachmentFiles>) =>
  import("./imageAttachment").then(m => m.prepareAttachmentFiles(...args));

/** Names of big pastes sent as files ("Pasted text.txt", "Pasted text 2.txt"). */
export const PASTED_NAME = /^Pasted text(?: \d+)?\.txt$/;

/** A big paste as a text file attachment ("Pasted text.txt"; `n` > 1 numbers it). */
export function pastedTextAttachment(text: string, n = 1): Attachment {
  const data = utf8Base64(text);
  return {
    id: Math.random().toString(36).slice(2),
    kind: "file",
    name: n > 1 ? `Pasted text ${n}.txt` : "Pasted text.txt",
    mime: "text/plain",
    data,
    preview: "",
    width: 0,
    height: 0,
    size: new TextEncoder().encode(text).length,
    pasted: text,
  };
}

/** How big a video sent from here is, by its name: its place in the chat is there before it is drawn. (A picture says so itself, ./pictureSize.ts.) */
const sizes = new Map<string, [number, number]>();
export const sizeOf = (name: string) => sizes.get(name);
export const keepSize = (a: Attachment) => { if (a.width && a.kind !== "image") sizes.set(a.name, [a.width, a.height]); };

/** A picture as it goes in a message: with the server's kind of note after it, so that it keeps its name (a pasted one has none). */
export const pictureParts = (a: Attachment): ContentPart[] => [
  { type: "image", mime: a.mime, data: a.data },
  ...(/^image(\.\w+)?$/.test(a.name) ? [] : [{ type: "text" as const, text: `[Attached image: ${a.name.replace(/\p{Cc}/gu, "")} · ${humanBytes(Math.floor((a.data.length * 3) / 4))}]` }]),
];

export type ImagePart = Extract<ContentPart, { type: "image" }>;
/** Undefined for one the server only told of: its bytes are asked for (./toldPicture.ts). */
export const imageSrc = (p: ImagePart) => ((p.data as PictureRef).id ? undefined : `data:${p.mime};base64,${p.data}`);
export interface OwnImage { part: ImagePart; src?: string; name?: string }
/** How large it is, where its message says so. */
export const toldSize = ({ data }: ImagePart): [number, number] | undefined => {
  const { width, height } = data as PictureRef;
  return width && height ? [width, height] : undefined;
};
/** A picture no larger than this stays as it is: a sign, an icon. */
export const TINY = 120;
/** The frame of one that is alone in a message of mine (chat.css). A very long one is cut, a tiny one has a little room around it: the viewer shows all of it. */
export const aloneShape = ([w, h]: [number, number] = [320, 240]) =>
  Math.max(w, h) > TINY ? { "--w": `${w}px`, "--shape": Math.min(6, Math.max(0.62, w / h)) } : { "--w": "0px", "--shape": 240 / (h + 24) };

/** The note after an attached image (the image itself is shown): it has its name. */
const ATTACHED_IMAGE = /^\[Attached image: (.+?) · [^\n]*\]\s*$/;
export const pictureName = (text: string) => ATTACHED_IMAGE.exec(text)?.[1];

/** The pictures of a message, each with the name it came with (a private chat keeps none). */
export function ownImages(content: readonly ContentPart[]): OwnImage[] {
  const out: OwnImage[] = [];
  for (const p of content) {
    if (p.type === "image") out.push({ part: p, src: imageSrc(p) });
    else if (p.type === "text" && out.length) out[out.length - 1].name ??= pictureName(p.text);
  }
  return out;
}

/** What stands beside the words: that note, and what the names in them are for (./named.ts). */
const ASIDE = /^\[Attached (image: [^\]\n]*\]\s*$|by name\]\n)/;

/** What the user typed in a message, without the notes that were added for what is attached. */
export function typedText(content: readonly ContentPart[], goal = "/goal "): string {
  return content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text" && !parseAttachedFile(p.text) && !ASIDE.test(p.text))
    .map((p) => p.text.replace(GOAL, goal))
    .join("\n");
}
/** How the server writes down a goal the person set with `/goal` (engine.rs `GOAL_SET`), and what a message sends for one. */
const GOAL = /^\[The user set the goal for this session\]\s*/;
export const goalMessage = (goal: string) => `[The user set the goal for this session]\n${goal}`;
export const setsGoal = (content: readonly ContentPart[]) => content.some((p) => p.type === "text" && GOAL.test(p.text));

/** Text as base64 of its UTF-8 bytes. */
export function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}


/** A file part the server added to a user message: `[Attached file: name · size · saved at /path]` (or a picture no model takes). */
export interface AttachedFile {
  name: string;
  size: string;
  path?: string;
  /** Inlined text content, if any. */
  text?: string;
  note?: string;
}

export function parseAttachedFile(text: string): AttachedFile | null {
  const m = /^\[Attached (?:file|image): (.+?) · ([^·\]]+?)(?: · saved at ([^\]\n]+))?\]/.exec(text);
  if (!m || ATTACHED_IMAGE.test(text)) return null;
  const rest = text.slice(m[0].length).replace(/^\n/, "");
  const fence = /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(rest);
  return {
    name: m[1],
    size: m[2].trim(),
    path: m[3]?.trim(),
    text: fence ? fence[1] : undefined,
    note: !fence && rest.trim() ? rest.trim().replace(/^\(|\)$/g, "") : undefined,
  };
}
