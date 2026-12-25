import { Show, onCleanup, onMount } from "solid-js";
import { clipboardFiles, isBigPaste, onReceivedFiles, pasteMayHide, transferFiles } from "../../lib/clipboard";
import { prepareAttachmentFiles, type AttachmentPreparation } from "../../lib/images";
import { toastError } from "../../lib/ui";
import { Icon } from "../icons";
import { openMenu } from "../primitives";

/** The composer and queued editor differ only in where their draft lives. */
export function attachmentInput(opts: {
  prepare: () => AttachmentPreparation;
  privateChat: () => boolean;
  textarea: () => HTMLTextAreaElement | undefined;
  pasteText: (text: string) => void;
  bigPaste?: (text: string) => boolean;
  enabled?: () => boolean;
  pasteKey?: () => string;
}) {
  const enabled = () => opts.enabled?.() ?? true;
  const addFiles = (files: File[] | Promise<File[] | null>, fallback?: string) => {
    const prep = opts.prepare(), key = opts.pasteKey?.();
    void prepareAttachmentFiles(files, prep, opts.privateChat(), () => {
      if (fallback && key === opts.pasteKey?.()) opts.pasteText(fallback);
    }).catch(e => toastError(e, "Could not attach file")).finally(prep.finish);
  };
  onMount(() => onCleanup(onReceivedFiles((files) => {
    if (!enabled() || document.activeElement !== opts.textarea()) return false;
    addFiles(files);
    return true;
  })));
  return {
    attach: addFiles,
    addFiles: (files: File[]) => { if (enabled()) addFiles(files); },
    onPaste(e: ClipboardEvent) {
      if (!enabled()) return;
      const dt = e.clipboardData, files = transferFiles(dt);
      if (files.length) {
        e.preventDefault();
        addFiles(files);
        return;
      }
      const text = dt?.getData("text/plain") ?? "";
      if (pasteMayHide(dt, text)) {
        e.preventDefault();
        addFiles(clipboardFiles(), text);
      } else if (text && isBigPaste(text) && opts.bigPaste?.(text)) e.preventDefault();
    },
  };
}

export function attachmentPicker(opts: { touch: boolean; privateChat: () => boolean; add: (files: File[]) => void }) {
  let file!: HTMLInputElement, camera!: HTMLInputElement;
  const picked = (input: HTMLInputElement) => {
    opts.add(Array.from(input.files ?? []));
    input.value = "";
  };
  return {
    button: (className: string, size = 18) => (
      <button type="button" class={className}
        aria-label={opts.touch ? "Attach a photo or file" : "Attach files"}
        aria-haspopup={opts.touch ? "menu" : undefined}
        data-tip={opts.privateChat() ? "Attach text files or images (private chats keep nothing on disk)" : "Attach files"}
        onClick={(e) => opts.touch ? openMenu(e.currentTarget, [
          { label: "Take photo", icon: "camera", onSelect: () => camera.click() },
          { label: "Photos & files", icon: "image", onSelect: () => file.click() },
        ], "top-start", { sheet: false, class: "attach-pop" }) : file.click()}
      ><Icon name="paperclip" size={size} /></button>
    ),
    inputs: () => <>
      <input ref={file} type="file" multiple hidden onChange={(e) => picked(e.currentTarget)}
        accept={opts.privateChat() ? "image/*,text/*,.md,.json,.csv,.yaml,.yml,.toml,.log,.ts,.tsx,.js,.rs,.py,.go,.sh,.sql" : undefined} />
      <Show when={opts.touch}>
        <input ref={camera} type="file" accept="image/*" capture="environment" hidden data-camera onChange={(e) => picked(e.currentTarget)} />
      </Show>
    </>,
  };
}
