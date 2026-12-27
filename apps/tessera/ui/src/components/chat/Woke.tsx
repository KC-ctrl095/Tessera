// The chat went on by itself: after how long, and why. What there is to read of that is one press away.
import { Show, createMemo, createSignal } from "solid-js";
import { Dynamic } from "solid-js/web";
import { howLong } from "../../lib/chatState";
import { plainText, type SessionState } from "../../lib/store";
import { indexOf, type UserEntry } from "../../lib/transcript";
import { fmtDuration } from "../../lib/util";
import { wokeBy } from "../../lib/woke";
import { Icon } from "../icons";

export function Woke(props: { entry: UserEntry; session: SessionState }) {
  const [open, setOpen] = createSignal(false);
  const woke = createMemo(() => wokeBy(plainText(props.entry.content)));
  // (What came before it may be fetched after it. Known once, it stays.)
  const rested = createMemo<number>((known) => {
    if (known) return known;
    const all = props.session.entries, at = indexOf(all, props.entry.seq);
    return at > 0 ? props.entry.ts - all[at - 1].ts : 0;
  }, 0);
  const after = () => rested() >= 1000 && `after ${howLong(1, rested() + 1) || fmtDuration(rested())}`;
  const more = () => woke()[1];
  return (
    <>
      <Dynamic component={more() ? "button" : "div"} type={more() ? "button" : undefined} class="small-line wake-head" aria-expanded={more() ? open() : undefined} onClick={() => more() && setOpen(!open())}>
        <Icon name="clock" size={14} />
        <b>Went on by itself</b>
        <span class="wake-text">{[after(), woke()[0]].filter(Boolean).join(" · ")}</span>
        <Show when={more()}><Icon name="chevronDown" size={13} class="chev" /></Show>
      </Dynamic>
      <Show when={more() && open()}><pre class="small-more wake-said">{more()}</pre></Show>
    </>
  );
}
