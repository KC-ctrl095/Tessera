// A picture in the chat that came apart from its message (lib/toldPicture.ts): its frame stands there until it is here.
import { Show, createEffect, createMemo, createSignal, on, onCleanup, untrack, type JSX } from "solid-js";
import type { ImagePart } from "../../lib/images";
import { wholeOf } from "../../lib/mediaStore";
import { state } from "../../lib/store";
import { toldAt, toldOf, want, type Told } from "../../lib/toldPicture";
import { fromMiddle } from "../../lib/visualFrame";
import { Tessellate } from "../icons";

/**
 * `opened`: somebody asked to see it. Else it is asked for as long as it is `near`. One that couldn't come stays a frame,
 * and is asked for again when somebody comes back to it or the connection returns.
 */
export function ToldImage(props: { at: Told; opened?: boolean; near?: boolean; style?: JSX.CSSProperties; alt: string; "data-name"?: string; onLoad?: (e: { currentTarget: HTMLImageElement }) => void }) {
  const { at } = props;
  const [src, setSrc] = createSignal<string>(), [drawn, setDrawn] = createSignal(false);
  /** Ends the asking. None: nothing is on its way. */
  const [stop, setStop] = createSignal<() => void>();
  let frame: Element | undefined;
  const stands = (el: Element) => void toldAt.set((frame = el), at);
  const off = () => (frame ? fromMiddle(frame) : 0);
  const online = createMemo(() => state.conn.state === "connected");
  createEffect(on([() => props.opened || props.near, online], ([wanted]) => {
    const asks = untrack(stop);
    if (wanted || wholeOf(at.id)) asks || setStop(() => want(at, props.opened ? 2 : 1, setSrc, () => setStop(), off));
    // (Somebody went past it.)
    else if (asks && !untrack(src)) { asks(); setStop(); }
  }));
  onCleanup(() => untrack(stop)?.());
  return (
    <Show when={src()} fallback={
      <span ref={stands} class="coming" role="img" aria-label={props.alt} data-name={props["data-name"]} style={props.style}>
        <Show when={stop()}><span class="vp-wait"><Tessellate size={9} /></span></Show>
      </span>
    }>
      {/* (Of the size it was told to have until it says itself how large it is.) */}
      <img ref={stands} src={src()} alt={props.alt} data-name={props["data-name"]} style={drawn() ? undefined : props.style} loading={props.opened ? undefined : "lazy"} decoding="async" onLoad={(e) => { setDrawn(true); props.onLoad?.(e); }} />
    </Show>
  );
}

/** One a tool came back with, in its opened step. Its size is known before it is here: as large as chat.css lets it be. */
export function ToolPicture(props: { of: ImagePart; class?: string }) {
  const at = toldOf(props.of)!, { width: w, height: h } = at;
  return <ToldImage at={at} opened alt="Tool output image" style={w && h ? { "aspect-ratio": `${w} / ${h}`, width: `min(${w}px, 100%, ${(320 * w) / h}px)` } : undefined} />;
}
