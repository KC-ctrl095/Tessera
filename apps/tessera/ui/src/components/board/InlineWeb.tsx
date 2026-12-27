import { Show, createEffect, createSignal, createUniqueId, on, onCleanup, onMount, untrack } from "solid-js";
import type { Whiteboard } from "../../proto/Whiteboard";
import { state } from "../../lib/store";
import { metered } from "../../lib/networkCost";
import { knownPreview, loadPreview, previewOf, retainPreview, retryIn, shotOf } from "../../lib/pagePreview";
import { watchNear } from "../../lib/visualFrame";
import { returnFocus } from "../../lib/inert";
import { Icon } from "../icons";
import { BackToChat, FullView } from "./FullView";
import { WebViewSlot } from "./WebViewSlot";

export function webPage(b?: Whiteboard): b is Whiteboard {
  return b?.content.type === "url" || b?.content.type === "local";
}

// Reading history must never start a browser, even when the original request
// was for a live page. Only a user click connects the existing canvas viewer.
//
// A shown page is its large picture across the column when the server made
// one (`details.preview`): the frame takes the picture's shape at once, and
// the bytes arrive when it comes near the screen. On a metered connection, or
// when the picture is known to be gone, it is one line with the small picture;
// on a metered one a tap on that picture brings the large one.
//
// The card's shape is decided once, when the result first shows, and kept: a
// failed request, a metered flag arriving later or another picture named by
// the result change what is inside the frame, never its size (the small
// picture stands in for a large one that can't or mustn't be had). A card that
// started as one line stays one line when the network recovers, on purpose.
//
// The large picture is kept only while its card is near the screen: a few
// seconds after it leaves, the card lets the picture go (the shot keeps its
// shape) and the chat's cache may drop it; coming back asks the cache again.

/** How long a card keeps its large picture after it leaves the screen's surroundings. */
const KEEP_MS = 3000;

export function InlineWeb(props: { board: Whiteboard; details?: unknown; session?: string; shape?: string | null }) {
  const id = `preview-${createUniqueId()}`;
  let root!: HTMLDivElement;
  let opener!: HTMLButtonElement;
  const [active, setActive] = createSignal(false);
  const [tab, setTab] = createSignal<string>();
  const current = () => state.boards[tab() ?? props.board.id];
  const close = () => {
    setActive(false);
    setTab(undefined);
  };
  onCleanup(close);

  const info = () => (props.session ? previewOf(props.details) : null);
  const small = () => shotOf(props.details);
  // The chat view whose cache holds the picture (set on mount).
  const [view, setView] = createSignal<Element>();
  // Near the screen (with KEEP_MS of grace on leaving); undefined until first known.
  const [near, setNear] = createSignal<boolean>();
  const [src, setSrc] = createSignal<string | null | undefined>();
  const [asked, setAsked] = createSignal(false);
  // The large picture couldn't be had (the small one stands in while it is asked again).
  const [missed, setMissed] = createSignal(false);
  // The large frame's shape (the picture's aspect ratio), null for one line, undefined until decided.
  const [shape, setShape] = createSignal<string | null | undefined>(props.shape);
  onMount(() => {
    setView(root.closest(".transcript") ?? root.closest(".pane") ?? document.body);
    let off: ReturnType<typeof setTimeout> | undefined;
    onCleanup(watchNear(root, (n) => {
      clearTimeout(off);
      if (n) setNear(true);
      else off = setTimeout(() => setNear(false), KEEP_MS);
    }));
    onCleanup(() => clearTimeout(off));
  });
  // Far away: let the picture go (a failure stays known, so it isn't asked again early).
  createEffect(() => {
    if (near() === false && typeof untrack(src) === "string") setSrc(undefined);
  });
  // The picture belongs to its chat and its id: another one starts afresh.
  createEffect(on(() => [view(), props.session, info()?.id] as const, ([v, session, id]) => {
    setMissed(false);
    setSrc(v && session && id ? knownPreview(v, session, id) : undefined);
  }));
  createEffect(() => {
    const v = view();
    if (!v || untrack(shape) !== undefined) return;
    const p = untrack(info), known = untrack(src);
    setShape(p && known !== null && (!untrack(metered) || !!known) ? `${p.width} / ${p.height}` : null);
  });
  const large = () => !!shape();
  /** The large picture may be asked for now: always, or on a metered link once asked for. */
  const allowed = () => !!info() && large() && (!metered() || asked());
  createEffect(() => {
    const p = info(), v = view();
    if (!p || !v || !allowed() || !near() || src() !== undefined) return;
    const session = props.session!;
    void loadPreview(v, session, p.id).then((got) => {
      // A later result for another picture must not land here.
      if (info()?.id !== p.id || props.session !== session) return;
      setSrc(got);
      if (!got) setMissed(true);
    });
  });
  // The cache keeps a picture while a card shows it.
  createEffect(() => {
    const p = info(), v = view();
    if (p && v && src()) onCleanup(retainPreview(v, props.session!, p.id));
  });
  // A request that failed for a passing reason (a lost connection) is made again later.
  createEffect(() => {
    const p = info(), v = view();
    if (!p || !v || src() !== null) return;
    const wait = retryIn(v, props.session!, p.id);
    if (wait === null) return;
    const t = setTimeout(() => setSrc(undefined), wait);
    onCleanup(() => clearTimeout(t));
  });
  /** Inside the kept frame: the small picture where the large one failed or mustn't be fetched. */
  const standIn = () => large() && !src() && (missed() || src() === null || !allowed()) ? small() : null;
  /** On a metered link the small picture asks for the large one. */
  const enlargeable = () => !!info() && !large() && src() !== null && !!small();
  const enlarge = (e: MouseEvent) => {
    const thumb = e.currentTarget as HTMLElement;
    setAsked(true);
    const p = info();
    if (p) setShape(`${p.width} / ${p.height}`);
    // The tapped picture is gone now: the card's opener takes the keyboard, but
    // only if it was on the picture or nowhere (never from where the user is).
    returnFocus(thumb, opener);
  };

  const site = () => {
    const c = props.board.content;
    if (c.type === "url") {
      try { return new URL(c.url).host; } catch { return "Web page"; }
    }
    return c.type === "local" ? `localhost:${c.port}` : "Web page";
  };
  const title = () => props.board.title.trim() || site();
  return (
    <div ref={root} class="inline-web" classList={{ "inline-web-large": large() }} data-web-board={props.board.id} data-preview={large() ? (src() ? "shown" : standIn() ? "stand-in" : "waiting") : enlargeable() ? "small" : undefined}>
      <div class="inline-web-card">
        <Show when={enlargeable()}>
          <button type="button" class="inline-web-thumb" aria-label="Show a larger picture of the page" onClick={enlarge}>
            <img src={small()!.src} alt="" />
          </button>
        </Show>
        <button ref={opener} type="button" class="inline-web-open" aria-haspopup="dialog" onClick={() => setActive(true)}>
          <Show when={large()}>
            <span class="inline-web-shot" classList={{ "stand-in": !!standIn() }} style={{ "aspect-ratio": shape()! }}>
              <Show when={src()} fallback={<Show when={standIn()}>{s => <img src={s().src} alt="" />}</Show>}>
                {s => <img src={s()} alt="" decoding="async" />}
              </Show>
            </span>
          </Show>
          <span class="inline-web-line">
            <Show when={!large() && !enlargeable() && small()} fallback={<Show when={!enlargeable()}><Icon name="globe" size={19} /></Show>}>
              {s => <span class="inline-web-thumb"><img src={s().src} alt="" onError={e => e.currentTarget.hidden = true} /></span>}
            </Show>
            <span class="inline-web-name"><strong>{title()}</strong><Show when={title() !== site()}><small>{site()}</small></Show></span>
            <span class="inline-web-go"><span class="inline-web-go-text">Open page</span> <Icon name="maximize" size={16} /></span>
          </span>
        </button>
      </div>
      <Show when={active() && webPage(current())}>
        <FullView anchor={opener} title={current().title} close={close}>
          <WebViewSlot paneId={id} board={current()} inline={{ close, switchTab: setTab }}
            fallback={<BackToChat close={close} />} />
        </FullView>
      </Show>
    </div>
  );
}
