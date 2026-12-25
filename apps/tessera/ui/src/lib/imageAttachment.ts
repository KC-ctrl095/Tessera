// Decode and encode only after an attachment is picked, not during first paint.
import { mediaKind } from "./mediaFrame";
import { isTextFile, MAX_FILE_BYTES, MAX_FILES, MAX_IMAGE_SIDE, MAX_PRIVATE_TEXT, type Attachment, type AttachmentPreparation } from "./images";
import { toast, toastError } from "./ui";

// Keep prepared pictures under the same model limit as the server upload path.
const MAX_MODEL_IMAGE_BYTES = 3_600_000;

export async function prepareAttachmentFiles(
  pending: File[] | Promise<File[] | null>, prep: AttachmentPreparation, privateChat: boolean, fallback: () => void,
) {
  const files = await pending;
  if (!files) { fallback(); return; }
  const warnLimit = () => toast({ level: "warning", message: `Attach at most ${MAX_FILES} files at a time.` });
  for (const file of files) {
    if (prep.count() >= MAX_FILES) { warnLimit(); return; }
    const image = /^image\/(png|jpeg|gif|webp|bmp|avif|heic|heif)$/.test(file.type);
    if (privateChat && !image && !(isTextFile({ name: file.name, mime: file.type }) && file.size <= MAX_PRIVATE_TEXT)) {
      toast({ level: "warning", title: file.name, message: "Private chats take text files and images only, because nothing from them is written to disk." });
      continue;
    }
    try {
      const a = await (image ? fileToAttachment(file) : fileToFileAttachment(file));
      // Another picker or paste can finish while this file is decoding.
      if (prep.count() < MAX_FILES) prep.append(a);
      else warnLimit();
    } catch (e) { toastError(e, "Could not attach file"); }
  }
}

/** Any other file, as-is (base64). */
export async function fileToFileAttachment(file: File): Promise<Attachment> {
  if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is larger than 25 MB`);
  const [dataUrl, seen] = await Promise.all([readAsDataUrl(file), watchable(file)]);
  return {
    id: Math.random().toString(36).slice(2),
    kind: "file",
    name: file.name || "file",
    mime: file.type || "application/octet-stream",
    data: dataUrl.slice(dataUrl.indexOf(",") + 1),
    preview: "",
    width: 0,
    height: 0,
    size: file.size,
    ...seen,
  };
}

/** What there is to see of a video before it is sent, and how long that or a recording is. Nothing where this device can't tell soon. */
function watchable(file: File): Promise<Partial<Attachment> | undefined> {
  const kind = mediaKind({ name: file.name, mime: file.type });
  if (kind !== "video" && kind !== "audio") return Promise.resolve(undefined);
  const el = document.createElement(kind), src = URL.createObjectURL(file);
  return new Promise<Partial<Attachment> | undefined>((done) => {
    setTimeout(() => done(found), 2500);
    let found: Partial<Attachment> | undefined;
    el.onerror = () => done(found);
    el.onloadedmetadata = () => {
      if (Number.isFinite(el.duration)) found = { seconds: el.duration };
      if (!(el instanceof HTMLVideoElement) || !el.videoWidth) return done(found);
      const { videoWidth: width, videoHeight: height } = el;
      found = { ...found, width, height };
      el.onseeked = () => {
        const k = Math.min(1, 288 / Math.min(width, height)), still = document.createElement("canvas");
        still.width = width * k;
        still.height = height * k;
        still.getContext("2d")!.drawImage(el, 0, 0, still.width, still.height);
        done({ ...found, preview: still.toDataURL("image/jpeg", 0.8) });
      };
      // (Its very first picture is black in many of them.)
      el.currentTime = Math.min(0.5, (el.duration || 0) / 2);
    };
    el.muted = true;
    el.preload = "auto";
    el.src = src;
  }).catch(() => undefined).finally(() => {
    el.removeAttribute("src");
    el.load();
    URL.revokeObjectURL(src);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image"));
    img.src = src;
  });
}

const readAsDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

/**
 * A JPEG whose EXIF orientation says "turn me" (cameras store a portrait shot sideways and add that tag).
 * The browser applies it when it draws the picture, so a redraw is upright.
 */
async function jpegIsTurned(file: Blob): Promise<boolean> {
  if (file.type !== "image/jpeg") return false;
  const b = new DataView(await file.slice(0, 65536).arrayBuffer());
  if (b.byteLength < 12 || b.getUint16(0) !== 0xffd8) return false;
  for (let i = 2; i + 4 <= b.byteLength; ) {
    const marker = b.getUint16(i);
    if (marker === 0xffda || (marker & 0xff00) !== 0xff00) return false; // the picture data begins
    const size = b.getUint16(i + 2);
    // APP1 "Exif\0\0", then a TIFF header: byte order, 42, offset of the first directory.
    if (marker === 0xffe1 && i + 18 <= b.byteLength && b.getUint32(i + 4) === 0x45786966) {
      const t = i + 10;
      const le = b.getUint16(t) === 0x4949;
      const u16 = (o: number) => b.getUint16(t + o, le);
      const dir = b.getUint32(t + 4, le);
      const n = t + dir + 2 <= b.byteLength ? u16(dir) : 0;
      for (let k = 0; k < n && t + dir + 2 + k * 12 + 10 <= b.byteLength; k++) {
        const e = dir + 2 + k * 12;
        if (u16(e) === 0x0112) return u16(e + 8) > 1;
      }
      return false;
    }
    i += 2 + size;
  }
  return false;
}

/** Read an image file, downscaling so its longer side is ≤ `maxSide` (2048px). */
export async function fileToAttachment(file: File, maxSide = MAX_IMAGE_SIDE): Promise<Attachment> {
  if (!file.type.startsWith("image/")) throw new Error(`${file.name || "File"} is not an image`);
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const { naturalWidth: w, naturalHeight: h } = img;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    // A small picture goes as it is, unless it is a JPEG the camera stored sideways: the tag that turns it upright is lost on the way, so it is redrawn.
    const passthrough = scale === 1 && /^image\/(png|jpeg|webp|gif)$/.test(file.type) && file.size <= MAX_MODEL_IMAGE_BYTES && !(await jpegIsTurned(file));
    let dataUrl: string;
    let mime = file.type;
    let width = w;
    let height = h;
    if (passthrough) {
      dataUrl = await readAsDataUrl(file);
    } else {
      width = Math.max(1, Math.round(w * scale));
      height = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, width, height);
      mime = file.type === "image/png" ? "image/png" : "image/jpeg";
      dataUrl = canvas.toDataURL(mime, 0.9);
      if (mime === "image/png" && dataUrl.length - dataUrl.indexOf(",") - 1 > MAX_MODEL_IMAGE_BYTES / 3 * 4) {
        mime = "image/jpeg";
        dataUrl = canvas.toDataURL(mime, 0.88);
      }
    }
    const data = dataUrl.slice(dataUrl.indexOf(",") + 1);
    return {
      id: Math.random().toString(36).slice(2),
      kind: "image",
      // Drawn anew it may be of another kind than the camera's: its name says what it is now.
      name: mime === file.type ? file.name || "image" : `${file.name.replace(/\.\w+$/, "") || "image"}.${mime === "image/png" ? "png" : "jpg"}`,
      mime,
      data,
      preview: dataUrl,
      width,
      height,
      size: file.size,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}
