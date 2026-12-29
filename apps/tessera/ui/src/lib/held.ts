// A list that sorts itself must not do it under a pointer or a finger: what they were about to press would be another row.
import { createSignal, onCleanup, onMount } from "solid-js";

/** Somebody is on `el`: the mouse moved over it and is still there, a finger touches it (and a moment longer, for a
 *  second tap), or the keyboard goes through it. A mouse that only lies there while they type elsewhere holds nothing. */
export function heldBy(el: () => HTMLElement): () => boolean {
  const [held, hold] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const on = () => { clearTimeout(timer); hold(true); };
  const off = (after = 0) => { clearTimeout(timer); timer = setTimeout(() => hold(false), after); };
  const mouse = (e: PointerEvent) => e.pointerType !== "touch" && on();
  const typed = (e: KeyboardEvent) => !el().contains(e.target as Node) && off();
  const came = (e: FocusEvent) => (e.target as Element).matches(":focus-visible") && on();
  const went = (e: FocusEvent) => !el().contains(e.relatedTarget as Node) && off();
  // (A finger that begins to scroll leaves as a pointer, but still touches.)
  const left = (e: Event) => (e as PointerEvent).pointerType !== "touch" && off(), lifted = () => off(1000);
  const events = [["pointermove", mouse], ["pointerleave", left], ["touchstart", on], ["touchend", lifted], ["touchcancel", lifted], ["focusin", came], ["focusout", went]] as const;
  onMount(() => {
    for (const [name, f] of events) el().addEventListener(name, f as EventListener, { passive: true });
    document.addEventListener("keydown", typed, true);
    window.addEventListener("blur", left);
  });
  onCleanup(() => {
    clearTimeout(timer);
    document.removeEventListener("keydown", typed, true);
    window.removeEventListener("blur", left);
  });
  return held;
}
