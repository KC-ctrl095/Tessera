// One clock for everything that says how long something takes or when a day began. It moves
// every 20 seconds, and at once when the app comes back to the screen.
import { createSignal } from "solid-js";

const [clock, setClock] = createSignal(Date.now());
/** The same by the second, for what runs: whoever says it, all of them say the same. */
const [second, setSecond] = createSignal(Date.now());
const tick = () => setClock(Date.now());
const tock = () => document.hidden || setSecond(Date.now());
setInterval(tick, 20_000);
setInterval(tock, 1000);
document.addEventListener("visibilitychange", () => { tick(); tock(); });
export { clock, second };
