// A sent message's attachments, back in the composer (queued messages, a message that is changed). Loads
// with those, not on the first screen.
import type { ContentPart } from "../proto/ContentPart";
import { PASTED_NAME, imageSrc, parseAttachedFile, pictureName, type Attachment } from "./images";

/** Bytes of a size as it is said in a message ("2.1 MB"). */
const bytes = (said: string) => parseFloat(said) * 1024 ** Math.max(0, " KMG".indexOf((/[KMG]/i.exec(said)?.[0] ?? " ").toUpperCase()));

/** A sent message's attachments, ready for the composer again. Its files stay on the server and go with it by name. */
export function messageAttachments(content: readonly ContentPart[]): Attachment[] {
  const attachments: Attachment[] = [];
  const id = () => Math.random().toString(36).slice(2);
  let n = 0;
  for (const p of content) {
    if (p.type === "image") {
      n++;
      const told = typeof p.data === "string" ? undefined : p.data, data = told ? "" : (p.data as string);
      attachments.push({
        id: id(),
        kind: "image",
        name: `image-${n}.${p.mime.split("/")[1]?.replace("jpeg", "jpg") || "png"}`,
        mime: p.mime,
        data,
        preview: imageSrc(p) ?? "",
        width: 0,
        height: 0,
        size: told?.size ?? Math.floor((data.length * 3) / 4),
        told,
      });
      continue;
    }
    if (p.type !== "text") continue;
    const named = pictureName(p.text), before = attachments.at(-1);
    if (named && before?.kind === "image") before.name = named;
    const f = parseAttachedFile(p.text);
    if (f) attachments.push({
      id: id(), kind: "file", name: f.name, mime: "", data: "", preview: "", width: 0, height: 0, size: bytes(f.size), kept: p.text,
      ...(PASTED_NAME.test(f.name) && f.text !== undefined ? { pasted: f.text } : {}),
    });
  }
  return attachments;
}
