// Whatever a chat hands over (a file, the agent's or mine, a note, a scheduled task) is drawn by a part of its own
// (FileCard.tsx). Until that is here, the frame it will take stands in its place.
import { Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { SharedFile } from "../../proto/SharedFile";
import { sizeOf } from "../../lib/images";
import { DEFAULT_SIZE, mediaKind, mediaShape, mediaSize } from "../../lib/mediaFrame";
import { onDemand } from "../../lib/onDemand";
import type { SessionState } from "../../lib/store";
import { argsObject } from "../../lib/tools";

export const filePart = onDemand(() => import("./FileCard"));

/** The frame a file will take, with its name. */
export function fileSlot(f?: Pick<SharedFile, "name" | "mime">, size?: string) {
  const kind = f && mediaKind(f);
  return kind ? (
    <div class="media-slot" classList={{ audio: kind === "audio" }}>
      <Show when={kind !== "audio"}><div class="media-frame" style={mediaShape(...(mediaSize(f as SharedFile) ?? sizeOf(f.name) ?? DEFAULT_SIZE))} /></Show>
    </div>
  ) : (
    <div class="shared-file tool-file">
      <span class="shared-file-icon" />
      <span class="shared-file-text"><span class="shared-file-name">{f?.name}</span><span class="shared-file-meta">{size}</span></span>
    </div>
  );
}

/** A note or a scheduled task the agent made: its name is there before its card. */
export function Made(props: { card: "NoteCallCard" | "ScheduleCard"; session: SessionState; callId: string; args: unknown; preparing?: boolean }) {
  void filePart.load();
  const said = () => argsObject(props.args);
  return <Show when={filePart.get()} fallback={fileSlot({ name: String(said()?.title ?? said()?.name ?? ""), mime: "" }, "\u00a0")}>{(part) => <Dynamic component={part()[props.card]} {...props} />}</Show>;
}
