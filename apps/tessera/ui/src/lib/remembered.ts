// What assistants remember is a list of entries on up to three shelves. The page that keeps
// it and the searches that find it agree here on where an entry begins and what it is called.
import { createSignal } from "solid-js";
import type { MemoryState } from "../proto/MemoryState";

export const SHELVES = [["user", "Shared profile"], ["personal", "Personal"], ["memory", "Shared work memory"]] as const;
export type Shelf = (typeof SHELVES)[number][0];

const BETWEEN = "\n§\n";
export const entriesOf = (text?: string) => (text ?? "").split(BETWEEN).map((t) => t.trim()).filter(Boolean);
export const asText = (entries: readonly string[]) => entries.join(BETWEEN);

/** Every entry with its shelf and its row in Memory & skills. */
export const remembered = (memory: MemoryState | null | undefined) => SHELVES.flatMap(([shelf, home]) =>
  entriesOf(memory?.[shelf]).map((text, i) => ({ text, home, target: { tab: "memory" as const, id: `kept-${shelf}-${i}` } })));

/** What the server had after the last change made here. Whoever shows entries follows it: Undo can be pressed after
 *  its page was left, and the search an entry was opened from still stands behind the page that deletes it. */
export const [rememberedNow, setRememberedNow] = createSignal<MemoryState>();
