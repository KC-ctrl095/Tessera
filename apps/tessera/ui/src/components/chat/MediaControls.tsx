// What the video player and a recording's line are made of: the bar to scrub on, the
// few filled signs, and one player sounding at a time.
import { Show, createSignal } from "solid-js";
import { clock } from "../../lib/mediaFacts";
import { clamp } from "../../lib/util";

const SPEAKER = "M4.5 9.6v4.8h3.2l4.6 4V5.6l-4.6 4z";
const DRAW = {
  play: () => <path d="M8 5.2v13.6l11-6.8z" />,
  pause: () => <path d="M7 5.5h3.6v13H7zM13.4 5.5H17v13h-3.6z" />,
  sound: () => <><path d={SPEAKER} /><path class="line" d="M15.4 9.2a4 4 0 0 1 0 5.6M17.9 6.7a7.6 7.6 0 0 1 0 10.6" /></>,
  silent: () => <><path d={SPEAKER} /><path class="line" d="M4 4l16 16" /></>,
};
export function Sign(props: { name: keyof typeof DRAW; size?: number }) {
  return <svg class="media-sign" width={props.size ?? 22} height={props.size ?? 22} viewBox="0 0 24 24" aria-hidden="true">{DRAW[props.name]()}</svg>;
}

/** How far something is, as a ring; what a tap does stands in it. */
export function Ring(props: { part: number; size?: number; stop?: boolean }) {
  return (
    <svg class="media-ring" width={props.size ?? 20} height={props.size ?? 20} viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="8.5" />
      <circle class="part" cx="10" cy="10" r="8.5" pathLength="100" stroke-dasharray={`${clamp(props.part * 100, 1, 100)} 100`} />
      <Show when={props.stop} fallback={<path d="M7.6 6.8h1.8v6.4H7.6zM10.6 6.8h1.8v6.4h-1.8z" />}><path d="M7.3 7.3h5.4v5.4H7.3z" /></Show>
    </svg>
  );
}

// One player at a time: starting a video or a recording pauses the one before.
let sounding: HTMLMediaElement | undefined;
export function alone(player: HTMLMediaElement) {
  if (sounding !== player) sounding?.pause();
  sounding = player;
}
/** Give a player's decoder and memory back: engines have few of them. */
export function release(player: HTMLMediaElement) {
  if (sounding === player) sounding = undefined;
  player.pause();
  player.removeAttribute("src");
  player.load();
}

const SPEEDS = [1, 1.25, 1.5, 2, 0.5];
/** The speed after this one, of a video and of a recording. */
export const faster = (rate: number) => SPEEDS[(SPEEDS.indexOf(rate) + 1) % SPEEDS.length];

/** Moving to a place in it while a finger drags: one jump at a time, the last one always. */
export function seeker(player: () => HTMLMediaElement) {
  let want: number | undefined;
  const go = () => {
    const p = player();
    if (want === undefined || p.seeking) return;
    const to = want;
    want = undefined;
    p.currentTime = to;
  };
  // Until the last one has begun, the player still tells of a place on the way there.
  return { to: (t: number) => { want = t; go(); }, landed: go, waits: () => want !== undefined };
}

/** Where it is: drag or tap anywhere on it, or the arrow keys. What is here already shows as a lighter part. */
export function Scrub(props: { at: number; length: number; loaded?: number; onSeek: (t: number) => void; onHold?: (on: boolean) => void }) {
  let bar!: HTMLDivElement;
  const [held, setHeld] = createSignal(false);
  const [tip, setTip] = createSignal<number>();
  const known = () => Number.isFinite(props.length) && props.length > 0;
  const part = (t: number) => (known() ? clamp(t / props.length, 0, 1) : 0);
  const place = (e: PointerEvent) => {
    const r = bar.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width, 0, 1) * props.length;
  };
  // Where a finger came down: it may only be on its way past, scrolling the chat. A tap or a drag along the bar moves the place.
  let from: number | undefined;
  // After a finger the engine goes on believing in a mouse where it was: only one that moves shows a time.
  let touched = false;
  const take = (e: PointerEvent) => {
    from = undefined;
    setHeld(true);
    props.onHold?.(true);
    setTip(place(e));
    props.onSeek(place(e));
  };
  const down = (e: PointerEvent) => {
    // Neither a swipe to the next tile nor a long press.
    e.stopPropagation();
    if (!known() || e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    touched = e.pointerType === "touch";
    if (touched) from = e.clientX;
    else take(e);
  };
  const move = (e: PointerEvent) => {
    if (!known()) return;
    if (from !== undefined && Math.abs(e.clientX - from) > 5) take(e);
    if (held()) e.stopPropagation();
    if (held() || (e.pointerType === "mouse" && (!touched || e.movementX || e.movementY))) setTip(place(e));
    if (held()) props.onSeek(place(e));
  };
  const up = (e: PointerEvent) => {
    if (from !== undefined && e.type === "pointerup") take(e);
    from = undefined;
    if (!held()) return;
    e.stopPropagation();
    setHeld(false);
    if (e.pointerType !== "mouse") setTip(undefined);
    props.onHold?.(false);
  };
  const key = (e: KeyboardEvent) => {
    const to = { ArrowLeft: props.at - 5, ArrowDown: props.at - 5, ArrowRight: props.at + 5, ArrowUp: props.at + 5, PageDown: props.at - 30, PageUp: props.at + 30, Home: 0, End: props.length }[e.key];
    if (to === undefined || !known() || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    props.onSeek(clamp(to, 0, props.length));
  };
  return (
    <div class="scrub" classList={{ held: held() }} role="slider" tabindex={known() ? 0 : -1} aria-label="Position" aria-valuemin={0} aria-valuemax={known() ? Math.round(props.length) : 0} aria-valuenow={Math.round(props.at)}
      aria-valuetext={`${clock(props.at)} of ${clock(props.length)}`} aria-disabled={!known()} data-noswipe
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={() => !held() && setTip(undefined)} on:keydown={key} onClick={(e) => e.stopPropagation()}>
      <div ref={bar} class="scrub-bar">
        <i class="scrub-loaded" style={{ width: `${clamp(props.loaded ?? 0, 0, 1) * 100}%` }} />
        <i class="scrub-played" style={{ width: `${part(props.at) * 100}%` }} />
        <i class="scrub-knob" style={{ left: `${part(props.at) * 100}%` }} />
        <Show when={tip() !== undefined}><span class="scrub-tip" style={{ left: `clamp(20px, ${part(tip()!) * 100}%, 100% - 20px)` }}>{clock(tip()!)}</span></Show>
      </div>
    </div>
  );
}
