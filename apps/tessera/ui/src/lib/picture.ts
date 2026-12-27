// What is changed for a picture of the page, and what comes after it within the same one.
let making = false;
/** `does` as a part of the picture that is being made right now (in an animation frame). */
export function inPicture(does: () => void) {
  making = true;
  try { does(); } finally { making = false; }
}
/** `does` with the picture that is being made, once what is changed for it is, else with the next one. Gives what takes it back. */
export function toPicture(does: () => void): () => void {
  if (!making) {
    const asked = requestAnimationFrame(does);
    return () => cancelAnimationFrame(asked);
  }
  let on = true;
  queueMicrotask(() => { if (on) does(); });
  return () => { on = false; };
}
