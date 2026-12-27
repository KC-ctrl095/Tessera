// Decodes the pictures a web view draws. Loads only with the tile.
import type { BrowserFrame } from "./browserView";

/** Something a canvas can draw, with its size in its own pixels. `close` frees it. */
export interface Picture {
  source: CanvasImageSource;
  width: number;
  height: number;
  close(): void;
}

/** The picture is the taker's to close. */
export type PictureSink = (picture: Picture, frame: BrowserFrame) => void;

export interface PictureStream {
  /** Resolves once shown or dropped, so the host gets its credit back. */
  push(frame: BrowserFrame): Promise<void>;
  close(): void;
}

const VP8 = "video/vp8";
const config: VideoDecoderConfig = { codec: "vp8", optimizeForLatency: true };
let vp8: Promise<boolean> | undefined;
let failed = false;
let fallback: (() => void) | undefined;

export async function takesVideo() {
  vp8 ??= globalThis.isSecureContext && typeof globalThis.VideoDecoder?.isConfigSupported === "function"
    ? VideoDecoder.isConfigSupported(config).then((c) => !!c.supported, () => false)
    : Promise.resolve(false);
  return !failed && await vp8 && !failed;
}

/** Re-attach live tiles without video if their decoder stops. */
export function onVideoFailure(fn: () => void) {
  fallback = fn;
}

function bytes(data: string) {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (native) return native(data);
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const frameBlob = (data: string, mime: string) => new Blob([bytes(data)], { type: mime });

type Job = { frame: BrowserFrame; order: number; done: () => void };

export function pictureStream(show: PictureSink): PictureStream {
  let closed = false;
  let serial = 0;
  let shown = 0;
  let busy = false;
  let next: Job | undefined;
  let lastVideo = Promise.resolve();
  let decoder: VideoDecoder | undefined;
  let width = 0;
  let height = 0;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, Job>();
  const video: Job[] = [];

  function paint(source: ImageBitmap | VideoFrame, w: number, h: number, job: Job) {
    if (closed || job.order <= shown) source.close();
    else {
      shown = job.order;
      show({ source, width: w, height: h, close: () => source.close() }, job.frame);
    }
  }

  async function still(job: Job) {
    busy = true;
    try {
      const bmp = await createImageBitmap(frameBlob(job.frame.data, job.frame.mime));
      paint(bmp, bmp.width, bmp.height, job);
    } catch { /* A broken picture: the next one will do. */ }
    finally {
      job.done();
      busy = false;
      const n = next;
      next = undefined;
      if (n) void still(n);
    }
  }

  function disarm() {
    clearTimeout(watchdog);
    watchdog = undefined;
  }

  function reset() {
    disarm();
    if (decoder && decoder.state !== "closed") decoder.close();
    decoder = undefined;
    for (const job of pending.values()) job.done();
    pending.clear();
  }

  function broken() {
    reset();
    for (const job of video.splice(0)) job.done();
    if (!closed && !failed) {
      failed = true;
      fallback?.();
    }
  }

  function feed() {
    while (video.length) {
      const job = video[0];
      const f = job.frame;
      // A key can replace the decoder once all earlier frames are decoded.
      if (f.key && pending.size) return;
      video.shift();
      if (closed || failed) { job.done(); continue; }
      try {
        if (f.key) {
          reset();
          width = f.width;
          height = f.height;
          const current = new VideoDecoder({
            output(pic) {
              const job = pending.get(pic.timestamp);
              if (decoder !== current || !job) { pic.close(); return; }
              pending.delete(pic.timestamp);
              if (!pending.size) disarm();
              try { paint(pic, pic.displayWidth, pic.displayHeight, job); }
              finally { job.done(); feed(); }
            },
            error() { if (decoder === current) broken(); },
          });
          decoder = current;
          current.configure(config);
        }
        if (!decoder || width !== f.width || height !== f.height) {
          reset();
          job.done();
          continue;
        }
        pending.set(job.order, job);
        decoder.decode(new EncodedVideoChunk({ type: f.key ? "key" : "delta", timestamp: job.order, data: bytes(f.data) }));
        // A decoder that accepts frames but never produces output must not
        // leave the host waiting for credit forever.
        watchdog ??= setTimeout(broken, 2000);
      } catch {
        job.done();
        broken();
      }
    }
  }

  return {
    push(frame) {
      const before = lastVideo;
      const done = new Promise<void>((done) => {
        if (closed) return done();
        const job = { frame, order: ++serial, done };
        if (frame.mime === VP8) {
          video.push(job);
          feed();
        } else if (busy) {
          next?.done();
          next = job;
        } else {
          void still(job);
        }
      });
      // A sharp still can finish first, but its acknowledgement is cumulative.
      const ordered = Promise.all([before, done]).then(() => {});
      if (frame.mime === VP8) lastVideo = ordered;
      return ordered;
    },
    close() {
      closed = true;
      next?.done();
      next = undefined;
      broken();
    },
  };
}
