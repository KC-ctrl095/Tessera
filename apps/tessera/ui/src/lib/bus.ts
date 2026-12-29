// Tiny per-pane command bus (slash commands / palette → pane header pickers).
export type PaneAction = "model" | "thinking" | "permission" | "rename" | "context" | "fast" | "folder" | "find" | "replace" | "line" | "voice" | "stop" | "goal" | "work" | "waiting" | "helpers";

const target = new EventTarget();

export function paneAction(paneId: string, action: PaneAction, onClose?: () => void) {
  return !target.dispatchEvent(new CustomEvent(paneId, { detail: { action, onClose }, cancelable: true }));
}

export function onPaneAction(paneId: string, cb: (a: PaneAction, onClose?: () => void) => true | void): () => void {
  const h = (e: Event) => {
    const { action, onClose } = (e as CustomEvent<{ action: PaneAction; onClose?: () => void }>).detail;
    if (cb(action, onClose)) e.preventDefault();
  };
  target.addEventListener(paneId, h);
  return () => target.removeEventListener(paneId, h);
}
