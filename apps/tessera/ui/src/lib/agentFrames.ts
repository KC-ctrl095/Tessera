// Tiles share the window's microphone and speakers. Only one voice host can
// run a conversation, but several boards can be open at once.
import { createSignal, onCleanup } from "solid-js";

const [frames, setFrames] = createSignal(0);
const [calling, setCalling] = createSignal(false);
export { calling };
export const boardOpen = () => frames() > 0;
export const boardNote = () => calling() && boardOpen() ? "Listening paused while the board is open" : "";

export function agentFrame() {
  setFrames(n => n + 1);
  onCleanup(() => setFrames(n => n - 1));
}

export function conversation() {
  setCalling(true);
  onCleanup(() => setCalling(false));
}
