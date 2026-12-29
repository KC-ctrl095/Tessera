import { For, Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { lineCount } from "../../lib/clipboard";
import { humanBytes, type Attachment } from "../../lib/images";
import { clock, factsLine } from "../../lib/mediaFacts";
import { reducedMotion, touchUi } from "../../lib/util";
import { openViewer } from "../../lib/viewer";
import { FileIcon } from "../files/FileIcon";
import { Icon, Spinner } from "../icons";
import { useBackToClose } from "../primitives";
import { filePart } from "./FileSlot";

export function ComposerAttachments(props: {
  files: Attachment[];
  visionWarning?: string;
  remove: (file: Attachment) => void;
  expand: (file: Attachment) => void;
}) {
  // Sent, it is a card at once.
  void filePart.load();
  const [peek, setPeek] = createSignal<string | null>(null);
  let chips!: HTMLDivElement;
  // The newest is in view. When they don't all fit it says how many there are.
  const [more, setMore] = createSignal(false);
  createEffect(on(() => props.files.length, (n, was = 0) => {
    if (n > was) chips.scrollTo({ left: chips.scrollWidth, behavior: was && !reducedMotion() ? "smooth" : "auto" });
    setMore(chips.scrollWidth > chips.clientWidth + 1);
  }));
  onMount(() => {
    const sizes = new ResizeObserver(() => setMore(chips.scrollWidth > chips.clientWidth + 1));
    sizes.observe(chips);
    onCleanup(() => sizes.disconnect());
  });
  // Open, it was opened last: Escape and Back close it before anything else.
  createEffect(on(() => props.files.some((a) => a.id === peek()), (open) => {
    if (!open) return;
    const close = () => setPeek(null);
    const key = (e: KeyboardEvent) => {
      const at = e.target as Element, box = chips.closest(".composer")!;
      if (e.key !== "Escape" || (at !== document.body && !box.contains(at)) || document.querySelector(".popover, .modal-backdrop") || box.querySelector("[role=listbox]")) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", key, true);
    onCleanup(() => window.removeEventListener("keydown", key, true));
    onCleanup(useBackToClose(close));
  }));
  const view = (a: Attachment) => {
    const all = props.files.filter((f) => f.kind === "image" && f.preview);
    openViewer(all.map((f) => ({ src: f.preview, alt: f.name, name: f.name })), all.indexOf(a));
  };
  return <>
    <div class="attach-row">
    <div ref={chips} class="attachments" role="group" aria-label="Attachments">
      <For each={props.files}>
        {(a) => (
          <Show when={a.pasted !== undefined}
            fallback={<AttachmentChip file={a} view={() => view(a)} remove={() => props.remove(a)} />}
          >
            <div class="file-chip pending pasted-chip" classList={{ open: peek() === a.id }}>
              <button
                type="button"
                class="pasted-open"
                aria-expanded={peek() === a.id}
                aria-label={`${pastedLabel(a)}: show it`}
                onClick={() => setPeek(peek() === a.id ? null : a.id)}
              >
                <Icon name="file" size={15} class="file-icon" />
                <span class="file-chip-name">{pastedLabel(a)}</span>
                <span class="file-chip-size">
                  {lineCount(a.pasted!).toLocaleString()} {lineCount(a.pasted!) === 1 ? "line" : "lines"} · {humanBytes(a.size)}
                </span>
              </button>
              <Remove name={pastedLabel(a)} act={() => props.remove(a)} />
            </div>
          </Show>
        )}
      </For>
    </div>
    <Show when={more()}><span class="attach-count">{props.files.length} files</span></Show>
    <Show when={props.visionWarning}>
      <span class="attach-warn">
        <Icon name="alert" size={13} /> {props.visionWarning} may not accept images
      </span>
    </Show>
    </div>
    <Show when={props.files.find((a) => a.id === peek())}>
      {(a) => (
        <div class="pasted-peek" role="region" aria-label={pastedLabel(a())}>
          <pre class="pasted-peek-text">{peekText(a().pasted ?? "")}</pre>
          <div class="pasted-peek-bar">
            <span class="pasted-peek-note">Sent as a file the agent reads in full</span>
            <button type="button" class="btn btn-sm btn-ghost" onClick={() => props.expand(a())}>
              Put in message
            </button>
            <button type="button" class="btn btn-sm btn-ghost" onClick={() => props.remove(a())}>
              Remove
            </button>
            <button type="button" class="icon-btn sm" aria-label="Close the preview" onClick={() => setPeek(null)}>
              <Icon name="x" size={14} />
            </button>
          </div>
        </div>
      )}
    </Show>
  </>;
}

/** "Pasted text", "Pasted text 2". */
const pastedLabel = (a: Attachment) => a.name.replace(/\.txt$/, "");

/** The preview shows the start of a huge paste (all of it is sent). */
function peekText(t: string): string {
  const MAX = 20_000;
  return t.length > MAX ? `${t.slice(0, MAX)}\n…` : t;
}

const Remove = (props: { name: string; act: () => void }) => (
  <button type="button" class="attachment-x" aria-label={`Remove ${props.name}`} onClick={() => props.act()}><Icon name="x" size={12} /></button>
);

function AttachmentChip(props: { file: Attachment; view: () => void; remove: () => void }) {
  const f = props.file, still = () => <img src={f.preview} alt={f.name} />;
  return <Show when={f.preview || f.told} fallback={
    <div class="file-chip pending" title={f.name}>
      <FileIcon name={f.name} />
      <div class="file-chip-info">
        <span class="file-chip-name">{f.name}</span>
        <span class="file-chip-size">{f.lost ? "Couldn't be loaded" : factsLine(f)}</span>
      </div>
      <Remove name={f.name} act={props.remove} />
    </div>
  }>
    <div class="attachment" title={f.name.startsWith("Pasted ") ? undefined : f.name}>
      <Show when={f.kind === "image" && f.preview} fallback={<span class="attachment-view" style={f.told && "display: grid; place-items: center"}>{f.told ? <Spinner /> : still()}<Show when={f.seconds}><span class="attachment-long">{clock(f.seconds!)}</span></Show></span>}>
        {/* The caret stays in the message: closed, one writes on. */}
        <button type="button" class="attachment-view" aria-label={`View ${f.name}`} onMouseDown={(e) => touchUi() || e.preventDefault()} onClick={props.view}>{still()}</button>
      </Show>
      <Remove name={f.name} act={props.remove} />
    </div>
  </Show>;
}
