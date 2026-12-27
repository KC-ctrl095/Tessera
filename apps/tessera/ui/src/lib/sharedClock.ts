// One clock for everything that says how long something takes or when a day began. It moves
// every 20 seconds, and at once when the app comes back to the screen.
import { createSignal } from "solid-js";

const [clock, setClock] = createSignal(Date.now());
/** The same by the second, for what runs: whoever says it, all of them say the same. */
const [second, setSecond] = createSignal(Date.now());
const tick = () => setClock(Date.now());
// (Between two of them by the time that passed: the computer's clock can be set back.)
let told = 0, beat = 0;
const tock = () => { if (!document.hidden) told = performance.now(), setSecond(Date.now()); };
/**
 * `does` with the next picture of the page, once, however often it was asked for by then. Where nobody sees the page (hidden,
 * on another workspace) no picture comes, and nothing is done for it.
 */
export function withNextPicture(does: () => void) {
  let asked = false;
  return () => {
    if (asked) return;
    asked = true;
    requestAnimationFrame(() => { asked = false; does(); });
  };
}
/** Something is drawn now anyway, several times a second (the working signs): the second comes along instead of in a picture of its own. */
export const drawn = () => { beat = performance.now(); if (beat - told > 900) tock(); };
setInterval(tick, 20_000);
setInterval(withNextPicture(() => { if (performance.now() - beat > 500) tock(); }), 1000);
document.addEventListener("visibilitychange", () => { tick(); tock(); });
export { clock, second };
