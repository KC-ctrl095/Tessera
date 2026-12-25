import { createMemo } from "solid-js";
import { second } from "./sharedClock";

/** Now, every second while `on` (all of them at the same moment), and at once when the app is back in front. */
export const useClock = (on: () => boolean) => createMemo<number>((was) => (on() ? second() : was), Date.now());
