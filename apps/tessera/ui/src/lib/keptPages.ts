// The pages agents show (in a tile of their own, or in a chat) whose tile is out of sight: behind another one, on another
// page, in another mosaic. They aren't drawn, but stay as they are for a while, with all that was entered in them.

/** How long one stays. */
const KEEP_MS = 10 * 60_000;
/** How many stay. With one more, the one that is out of sight the longest goes, of those nobody has `used` if there is one. */
const KEEP = 3;

const kept = new Map<() => void, boolean>();
const trim = () => { while (kept.size > KEEP) ([...kept].find(([, used]) => !used) ?? [...kept][0])[0](); };

/** Keep a page that went out of sight, until `go` is called. The function returned ends that: it is in view again, or gone. */
export function keepPage(go: () => void, used = true): () => void {
  const end = () => {
    clearTimeout(timer);
    kept.delete(leave);
  };
  const leave = () => {
    end();
    go();
  };
  const timer = setTimeout(leave, KEEP_MS);
  kept.set(leave, used);
  // (Not at once: the one that comes in its place may be told of a moment later, and is no longer one of them then.)
  queueMicrotask(trim);
  return end;
}
