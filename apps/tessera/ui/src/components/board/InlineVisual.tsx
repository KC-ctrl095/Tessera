// A visual drawn right in the chat, where the agent showed it: a chart or a
// diagram (HTML in a sandboxed frame), notes or a picture. Full width of the
// message column, with a few small actions: enlarge in place, save, and more
// one step deeper. A page is always drawn: too wide, it is drawn smaller, all of
// it; tall, it opens to its full height in place. Only one that drew
// nothing is a line with a way to try again.
//
// A first measurement fits it to its content while nobody is reading (the chat is
// followed, just opened, or it is off the screen). A reader's page never moves by
// itself. Pages exist
// only near the visible part of the chat, so long chats with many visuals stay light.
import { Match, Show, Switch, batch, createEffect, createMemo, createResource, createRoot, createSignal, on, onCleanup, onMount, untrack, useContext, type JSX } from "solid-js";
import { call } from "../../lib/store";
import { boardId } from "../../lib/mdstream";
import type { Whiteboard } from "../../proto/Whiteboard";
import { render } from "solid-js/web";
import { BOARD_KIND, kindOf } from "../../lib/boards";
import { askAboutBoard, confirmDeleteBoard, htmlFrameSrc } from "../../lib/boardControls";
import { prefs, resolvedTheme } from "../../lib/prefs";
import { fileNameFor, saveBlob } from "../../lib/files";
import { boardCapture } from "../../lib/boardFrames";
import { canCaptureHere } from "../../lib/snapshot";
import { toast } from "../../lib/ui";
import { base64Blob, copyText } from "../../lib/util";
import { openViewer } from "../../lib/viewer";
import { webAccess } from "../../lib/backend";
import { HOST_LOADS } from "../../lib/webVisual";
import { DEFAULT_HEIGHT, MAX_HEIGHT, MIN_HEIGHT, answered, closedHeight, guardKeyboard, handled, knownHeight, markLoading, needsTap, newWord, rememberHeight, sizeGuard, unread, visualQuery, watchBelow, watchCap, watchFrame, watchNear } from "../../lib/visualFrame";
import { VisualPlacement, type Placement } from "../../lib/visuals";
import { needBoardContent } from "../../lib/visualCalls";
import type { Placed } from "../../lib/visualPlaces";
import { agentFrame, boardNote, calling } from "../../lib/agentFrames";
import { keepPage } from "../../lib/keptPages";
import { useVoice } from "../../lib/voice-host";
import { READABLE, filled, laidOutAt, layoutFor, widthNeed, type Drawing, type Size } from "../../lib/visualFit";
import { Enlarge, FigureView, fillView } from "./FullView";
import { Markdown } from "../chat/Markdown";
import { Icon, Tessellate } from "../icons";
import { openMenu, type MenuItem } from "../primitives";
import "../../styles/visuals.css";

export { boardForBlock, placesOf } from "../../lib/visualCalls";

/** Attach only after Markdown inserts the slot into the chat. Dispose with the row. */
export function mountPlacedVisual(el: HTMLElement, placement: Placement, text: string, at: number | undefined, literal: () => Node[]) {
  const id = boardId(text);
  // The chunk or a streaming render may finish outside Solid's pane context.
  const options = { owner: placement.owner ?? undefined };
  const board = () => id ? placement.board(id) : undefined;
  // A slot shown empty while this part loaded keeps that frame (lib/mdstream.ts): the visual fills it.
  const fill = el.classList.contains("waiting") && !!el.style.height;
  if (at === undefined) {
    el.setAttribute("aria-busy", "true");
    return render(() => <InlineVisual callId={`placed:${id}`} board={board()} title="Visual" preview fill={fill} />, el, undefined, options);
  }
  return render(() => {
    // The message moves from the stream into the history on its own frame: until it has a place there, the last one stands.
    const place = createMemo<Placed>((was) => placement.place(placement.key(at)) ?? was, "draw");
    // Not a visual's id: what the agent wrote. An id that shows nothing (deleted, never made) leaves nothing behind.
    if (!id) return literal();
    createEffect(() => {
      if (board() && place() === "draw") return;
      el.classList.remove("waiting");
      el.style.height = "";
    });
    return (
      <Show when={place() !== "none" && board()}>{(b) =>
        <Show when={place() === "draw"} fallback={<VisualMoved board={b()} to={(place() as { to: string }).to} />}>
          <InlineVisual callId={`placed:${id}`} place={placement.key(at)} board={b()} title="Visual" fill={fill} />
        </Show>
      }</Show>
    );
  }, el, undefined, options);
}

/** How long a page stays after scrolling far away (a quick look back doesn't reload it). */
const KEEP_MS = 8000;
/**
 * Content that hasn't drawn this long after it was first asked for is a line that says so
 * (content that comes later still replaces it). Nothing else waits on it.
 */
const DEADLINE_MS = 5000;
/** A page gets this long to arrive (a phone on a weak link), and one that loaded and says it is empty this long to draw. */
const LOAD_MS = 20_000;
const EMPTY_MS = 2000;
/** The first measurements belong together (fonts, a chart that draws after loading). */
const SETTLE_MS = 1500;
/** Less than this below the fold isn't worth a button. */
const REST = 8;
/** A page no taller than this has yet to draw ("Loading…"). */
const STRIP = 96;
/** A body's height when nothing is remembered for the figure, per kind of content. */
const FRAME: Record<string, number> = { html: DEFAULT_HEIGHT, markdown: 200, image: DEFAULT_HEIGHT };
const boardKey = (b: Whiteboard) => `${b.id}:${b.version}`;

/** What became of a visual here: how it is laid out, for the figure and for the agent (`board_drawn`). `passing`: seen, but about to be laid out at another width. */
type Result = { state: "drawn" | "blank" | "failed"; width?: number; height?: number; scale?: number; errors?: string[]; note?: string; retry?: boolean; passing?: boolean };

/**
 * The height of a figure's body: what it took at about this width when last
 * seen, else its kind's default, within the chat's share. A width of 0 (no
 * layout yet, a closed fold) only means nothing is remembered for it.
 */
function frameFor(board: Whiteboard | undefined, width: number, cap: number) {
  const known = board ? knownHeight(board.id, width) : undefined;
  return Math.max(MIN_HEIGHT, closedHeight(known ?? FRAME[board?.content.type ?? "html"] ?? DEFAULT_HEIGHT, cap));
}

/** Visuals opened to their full height, by place: a row that leaves the page and returns is as it was. */
const opened = new Set<string>();
/** What this app already told the server (once per version, column width and outcome). */
const told = new Set<string>();

/** Pages that drew nothing here: shown again, they are a line from the start (and still get their chance to draw). */
const nothing = new Set<string>();

const viewOf = (el: Element) => el.closest(".transcript")?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
/** Whether `el` can be seen: in the visible part of its chat, on the screen, uncovered. */
function inView(el: HTMLElement) {
  const r = el.getBoundingClientRect(), view = viewOf(el);
  return r.bottom > view.top && r.top < view.bottom && !document.hidden && !el.closest("[inert]") && el.clientWidth > 0;
}
/** Where its lower edge is: below the visible part of its chat (1: another height moves nothing in sight), in it (0) or above it (-1). */
function footAt(el: Element) {
  const y = el.getBoundingClientRect().bottom, view = viewOf(el);
  return y >= view.bottom ? 1 : y <= view.top ? -1 : 0;
}

// A tool row whose visual is still being written, or waits for the answer to
// place it, takes no room (an attribute, not a class: the row's own classes
// belong to the transcript). Several figures can share one row.
const tuckers = new WeakMap<Element, Set<Element>>();
function tuck(row: Element, by: Element, on: boolean) {
  let set = tuckers.get(row);
  if (on) tuckers.set(row, (set ??= new Set()).add(by));
  else set?.delete(by);
  row.toggleAttribute("data-tucked", !!set?.size);
}

/**
 * `fill`: drawn in an answer's slot (lib/mdstream.ts) that was
 * shown with its frame before this part loaded, so the figure fills it.
 * `place`: its key among the chat's places (lib/visualPlaces.ts).
 */
export function InlineVisual(props: { callId: string; place?: string; board?: Whiteboard; title: string; drawing?: boolean; staging?: boolean; preview?: boolean; fill?: boolean }) {
  let box!: HTMLElement;
  let body!: HTMLDivElement;
  const chat = useContext(VisualPlacement);
  const b = () => props.board;
  const kind = () => (b() ? kindOf(b()) : "html");
  const [near, setNear] = createSignal(false);
  const [live, setLive] = createSignal(false);
  const [reload, setReload] = createSignal(0);
  // The most of the chat's height it may take (lib/visualFrame.ts SCREEN_SHARE).
  const [cap, setCap] = createSignal(MAX_HEIGHT);
  // The body's height before "Show all" (see frameFor), undefined while there is no
  // board yet (its row takes no room then) or when it fills a slot's frame.
  const [frame, setFrame] = createSignal<number>();
  // How tall the visual is here, once measured.
  const [natural, setNatural] = createSignal<number>();
  const [result, setResult] = createSignal<Result | undefined>(untrack(() => b() && nothing.has(boardKey(b()!))) ? { state: "blank" } : undefined);
  // Its own content had its time: DEADLINE_MS from when it was first asked for
  // (the figure came near the screen, or at once for a preview), counted once.
  // What hasn't drawn by then is a line with a way to try again.
  const [overdue, setOverdue] = createSignal(false);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const ask = () => (deadline ??= setTimeout(() => setOverdue(true), DEADLINE_MS));
  onCleanup(() => clearTimeout(deadline));
  const decide = () => {
    const x = untrack(b);
    if (x) setNatural((h) => h ?? knownHeight(x.id, body.clientWidth));
    if (props.fill || untrack(frame) !== undefined || (!x && !props.preview)) return;
    setFrame(frameFor(x, body.clientWidth, untrack(cap)));
  };
  onMount(() => {
    if (props.preview) {
      onCleanup(watchCap(box, setCap));
      decide();
      ask();
      return;
    }
    let end = () => {};
    const go = () => setLive(false);
    const stop = watchNear(box, (n) => {
      setNear(n);
      end();
      if (n) {
        setLive(true);
        return ask();
      }
      const off = setTimeout(go, KEEP_MS);
      end = () => clearTimeout(off);
    }, undefined, () => {
      end();
      if (live() && kind() === "html") end = keepPage(go, tappedAt > 0);
    });
    const unwatch = watchCap(box, setCap);
    decide();
    onCleanup(() => {
      stop();
      unwatch();
      end();
    });
  });
  // A board that comes after the slot (a tool row that was being written) gets its frame then.
  createEffect(() => {
    if (b()) decide();
  });
  createEffect(() => {
    const x = b();
    if (near() && x) needBoardContent(x.id);
  });

  const [full, setOpener] = createSignal<HTMLElement>();
  /** Its page as it stands in the chat. On the whole window it is that same one, with all that was chosen in it. */
  let page: Page | undefined;
  const [taken, setTaken] = createSignal<Page>();
  const setFull = (opener: HTMLElement) => {
    setTaken(page?.moves() ? page : undefined);
    setOpener(opener);
  };
  const voice = useVoice();
  const gated = createMemo(() => {
    const x = b();
    if (x?.content.type !== "html") return false;
    // The pane also knows about a tap while the voice host is still loading.
    const pending = !voice?.host() && voice?.view();
    return needsTap(boardKey(x)) || calling() || (pending && pending.conversation && pending.phase !== "idle");
  });
  onMount(() => {
    // A tool row whose visual is still being written or waits for the answer to
    // place it takes no room (a plain attribute: no :has() deciding the row's size).
    const row = box.parentElement?.classList.contains("item") ? box.parentElement : null;
    if (!row) return;
    createEffect(() => tuck(row, box, placing() || (!b() && !props.preview)));
    onCleanup(() => tuck(row, box, false));
  });
  // The stream can commit and remove the tool result on separate frames.
  // Hold a staged result through that handoff, not an unrelated history row.
  const [placing, setPlacing] = createSignal(false);
  createEffect(() => {
    if (props.staging) setPlacing(true);
    else if (untrack(placing)) {
      const settle = setTimeout(() => setPlacing(false), 250);
      onCleanup(() => clearTimeout(settle));
    }
  });

  // ── its height ────────────────────────────────────────────────────────
  const openKey = () => (b() ? `${props.place ?? props.callId}:${b()!.id}` : "");
  const [isOpen, setOpen] = createSignal(false);
  createEffect(() => setOpen(opened.has(openKey())));
  let firstAt = 0, relaidAt = -Infinity, tappedAt = -Infinity, heldAt = -Infinity, width = 0, last = 0;
  createEffect(on(() => b()?.version, () => (firstAt = 0), { defer: true }));
  // It takes its own height where that moves nothing in sight (its foot is below the view), when the
  // reader asked for it (pressed something in the page), and while it first draws itself if nobody is
  // reading (the chat is followed or just opened) or it is above the view. Later it may only grow, where
  // nobody is reading or it was no more than a line. A page that keeps changing must not keep moving the
  // chat: held, all of it is behind "Show all", until its foot has gone below the view. Another column
  // width lays the whole chat out again anyway.
  const [held, setHeld] = createSignal(false);
  const settle = () => {
    setHeld(false);
    if (props.fill) box.parentElement!.style.height = "";
    setNatural(last);
    setFrame(closedHeight(last, cap()));
  };
  const measure = (h: number) => untrack(() => {
    const x = b(), w = body.clientWidth;
    if (!x || !w || h <= 0) return;
    const now = performance.now(), recent = (at: number) => now - at < SETTLE_MS;
    const was = last;
    last = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(h)));
    if (width && Math.abs(w - width) > 1) relaidAt = now;
    // (A page may need a moment to draw itself to its new width.)
    const relaid = recent(relaidAt);
    if (!firstAt || relaidAt === now) firstAt = now;
    width = w;
    rememberHeight(x.id, last, w);
    const closed = closedHeight(last, cap());
    if (last === natural() && closed === frame()) return void setHeld(false);
    const foot = footAt(box), grows = closed > (frame() ?? body.clientHeight);
    const own = relaid || placing() || foot > 0 || recent(tappedAt) || (recent(firstAt) && (foot < 0 || unread(box))) ||
      (grows && ((was > 0 && was < STRIP) || unread(box)));
    if (!own) {
      heldAt = now;
      return batch(() => { setHeld(true); setNatural((n) => Math.max(n ?? 0, last)); });
    }
    batch(settle);
    // Once it is that tall on the page, before the chat follows its end there.
    if (recent(tappedAt)) queueMicrotask(() => chat?.resized(box));
  });
  /** The reader pressed or changed something in the page. What that opened may have come while the finger was still down. */
  const tapped = () => {
    tappedAt = performance.now();
    if (untrack(held) && tappedAt - heldAt < SETTLE_MS) measure(last);
  };
  // More room than when it was measured (the keyboard has closed, the phone was turned): the chat is laid out
  // anew, so it takes that at once, held or not. Not a measurement: one at the new width is still to come.
  createEffect(on(cap, (now, was) => { if (was && now > was && last && closedHeight(last, now) > (frame() ?? body.clientHeight)) batch(settle); }));
  const quiet = () => !!result() && result()!.state !== "drawn" && !gated();
  // The rest of a tall one waits under a fade.
  const rest = () => !quiet() && kind() !== "image" && !props.preview && !!natural() && natural()! > (frame() ?? body.clientHeight) + REST;
  const height = () => (quiet() ? undefined : isOpen() && natural() ? natural() : frame());
  const toggle = () => {
    const on = !isOpen();
    if (on) opened.add(openKey());
    else {
      opened.delete(openKey());
      // Asked for: the closed height is its own now, not the frame it happened to get.
      setFrame(closedHeight(natural()!, cap()));
    }
    if (props.fill) box.parentElement!.style.height = "";
    setOpen(on);
  };
  createEffect(() => {
    // A line takes a line's room, also in a slot that was shown with a frame.
    if (props.fill && quiet()) box.parentElement!.style.height = "";
  });
  const again = () => {
    clearTimeout(deadline);
    deadline = undefined;
    setOverdue(false);
    setResult(undefined);
    setReload((n) => n + 1);
    needBoardContent(b()!.id);
    ask();
  };

  // ── what the agent learns about it ───────────────────────────────────────
  createEffect(() => {
    const x = b(), r = result();
    if (!x || !r || r.passing || props.preview) return;
    const seen = height() ?? body.clientHeight;
    const send = setTimeout(() => {
      const key = `${boardKey(x)}:${body.clientWidth}:${r.state}`;
      if (told.has(key)) return;
      told.add(key);
      const tall = Math.round((r.height ?? 0) * (r.scale ?? 1));
      void call({ method: "board_drawn", params: { id: x.id, version: x.version, drawing: {
        state: r.state, width: Math.round(r.width ?? 0), height: Math.round(r.height ?? 0), shown: r.state === "drawn" ? Math.min(Math.round(seen), tall) : 0,
        scale: Math.round((r.scale ?? 1) * 100), on_screen: inView(box), ...(r.errors ? { errors: r.errors } : {}),
      } } }).catch(() => {/* an older server */});
    }, 400);
    onCleanup(() => clearTimeout(send));
  });

  const close = () => {
    // Before the view goes: a page that leaves the document would start over. The keyboard doesn't go back with it, but to the button.
    if (taken() && reader?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    taken()?.back();
    setTaken(undefined);
    setOpener(undefined);
  };
  const title = () => b()?.title || props.title;
  let reader: HTMLDivElement | undefined;
  /** What the card's page says about how it is looked at, for its enlarged copy. */
  let looked: string | undefined;
  const fileName = (ext: string) => fileNameFor(b()?.title ?? props.title, ext, "visual");

  const save = async () => {
    const x = b();
    if (!x) return;
    const c = x.content;
    if (c.type === "image") return saveBlob(fileName(c.mime.split("/")[1]?.replace("svg+xml", "svg") || "png"), c.mime, base64Blob(c.data, c.mime));
    if (c.type === "markdown") return saveBlob(fileName("md"), "text/markdown", new Blob([c.markdown], { type: "text/markdown" }));
    if (c.type !== "html") return;
    // The apps take a picture of it as you see it; a browser saves the page.
    if (canCaptureHere && (await savePicture())) return;
    return savePage();
  };
  const savePage = async () => {
    const c = b()?.content;
    if (c?.type !== "html") return;
    return saveBlob(fileName("html"), "text/html", new Blob([standalonePage(c.html, b()!.title)], { type: "text/html" }));
  };
  const savePicture = async (): Promise<boolean> => {
    const frame = (reader?.isConnected ? reader : body).querySelector<HTMLElement>(".ivis-frame-box:has(iframe)");
    if (!frame) return false;
    frame.scrollIntoView({ block: "nearest", behavior: "instant" as ScrollBehavior });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const r = frame.getBoundingClientRect();
    const x = Math.max(0, r.left);
    const y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x;
    const h = Math.min(innerHeight, r.bottom) - y;
    if (w < 8 || h < 8) return false;
    try {
      const shot = await boardCapture({ x, y, width: w, height: h, viewportWidth: innerWidth, viewportHeight: innerHeight });
      if (!shot) return false;
      await saveBlob(fileName(shot.mime === "image/jpeg" ? "jpg" : "png"), shot.mime, base64Blob(shot.data, shot.mime));
      return true;
    } catch {
      return false;
    }
  };

  const copyWhat = (): { label: string; text: string } | null => {
    const c = b()?.content;
    if (c?.type === "html") return { label: "Copy HTML", text: c.html };
    if (c?.type === "markdown") return { label: "Copy text", text: c.markdown };
    return null;
  };
  const more = (anchor: HTMLElement) => {
    const x = b();
    if (!x) return;
    const items: MenuItem[] = [
      { label: "Save", icon: "download", onSelect: () => void save() },
      { label: "Ask about this", icon: "chat", description: "Mention it in the chat's message box", onSelect: () => { close(); void askAboutBoard(x, null); } },
    ];
    if (x.content.type === "html") {
      items.push({ label: "Reload", icon: "refresh", onSelect: () => setReload((n) => n + 1) });
      if (canCaptureHere) items.push({ label: "Save as a web page", icon: "download", onSelect: () => void savePage() });
    }
    const cw = copyWhat();
    if (cw) items.push({ label: cw.label, icon: "copy", onSelect: () => void copyText(cw.text).then((ok) => ok && toast({ level: "success", message: "Copied", timeout: 1400 })) });
    items.push({ separator: true });
    items.push({ label: "Delete visual…", icon: "trash", danger: true, description: "Removes it everywhere", onSelect: () => void confirmDeleteBoard(x) });
    openMenu(anchor, items, "bottom-end");
  };

  const Quiet = () => (
    <div class="ivis-line" role="note">
      <span>{result()!.note ?? noDrawing(result()!.errors)}</span>
      <Show when={result()!.retry !== false}>
        <button type="button" class="link-btn" onClick={again}>Try again</button>
      </Show>
    </div>
  );

  return (
    <figure ref={box} class="ivis" classList={{ [`ivis-${kind()}`]: true, drawing: !b() && !props.preview, staging: placing(), quiet: quiet(), fill: !!props.fill && height() === undefined && !quiet() }} style={{ "--ivis-cap": `${cap()}px` }} data-visual-call={props.callId} data-place={props.place ?? props.callId} data-board={b()?.id}>
      <Show when={b()}>
        <figcaption class="ivis-title">
          <span>{title()}</span>
          {/* A picture is enlarged in the viewer, as a tap on it does: once its bytes are here. */}
          <Show when={!props.preview && (kind() !== "image" || pictureSrc(b()!))} fallback={<span class="figure-open" aria-hidden="true" />}>
            <Enlarge open={(el) => (kind() === "image" ? viewPicture(b()!) : setFull(el))} fallback={!!gated()} />
          </Show>
        </figcaption>
      </Show>
      <div ref={body} class="ivis-body" inert={quiet() || placing()} style={{ height: height() === undefined ? undefined : `${height()}px` }}>
        <Show when={!props.preview || b()?.content.type === "html"} fallback={<div class="ivis-frame-box" />}>
        <Show
          when={b()}
          fallback={
            <div class="ivis-wait" role="status">
              <Tessellate size={8} />
              <span>{props.drawing ? "Drawing…" : "Putting it up…"}</span>
            </div>
          }
        >
          {(x) => (
            <Switch>
              <Match when={x().content.type === "html" && !gated()}>
                <HtmlVisual board={x()} live={live() || !!taken()} reload={reload()} hold={(p) => { page = p; if (!p) setTaken(undefined); }} close={close} body={() => body} title={title()} overdue={overdue()} enlarge={setFull} tapped={tapped} viewed={(v) => (looked = v)}
                  drawn={(r) => untrack(() => { nothing[r.state === "blank" ? "add" : "delete"](boardKey(x())); setResult(r); if (r.state === "drawn" && !r.passing && !props.preview) measure(r.height! * r.scale!); })} />
              </Match>
              <Match when={x().content.type === "markdown"}>
                <Show when={(x().content as { markdown: string }).markdown} fallback={<Pending overdue={overdue()} late={setResult} />}>
                  <div class="ivis-prose" ref={(el) => {
                    const ro = new ResizeObserver(() => {
                      const { width, height } = el.getBoundingClientRect();
                      if (!height) return;
                      measure(height);
                      setResult({ state: "drawn", width, height });
                    });
                    ro.observe(el);
                    onCleanup(() => ro.disconnect());
                  }}>
                    <Markdown text={(x().content as { markdown: string }).markdown} />
                  </div>
                </Show>
              </Match>
              <Match when={x().content.type === "image"}>
                <ImageVisual board={x()} body={() => body} overdue={overdue()} late={setResult} shown={(w, h) => { measure(h); setResult({ state: "drawn", width: w, height: h }); }} />
              </Match>
            </Switch>
          )}
        </Show>
        </Show>
      </div>
      <Show when={quiet()}><Quiet /></Show>
      <Show when={held()}><i class="ivis-foot" ref={(el) => onMount(() => onCleanup(watchBelow(el, settle)))} /></Show>
      <Show when={rest() || (isOpen() && natural()! > closedHeight(natural()!, cap()))}>
        <button type="button" class="ivis-more" classList={{ over: !isOpen() }} aria-expanded={isOpen()} onClick={toggle}>
          {isOpen() ? "Show less" : "Show all"} <Icon name={isOpen() ? "chevronUp" : "chevronDown"} size={14} />
        </button>
      </Show>
      <Show when={full() && b()}>{x =>
        <FigureView anchor={full()!} title={title()} said="From the agent" close={close} actions={
          <button type="button" class="btn btn-sm" aria-label="Visual options" aria-haspopup="menu" onClick={e => more(e.currentTarget)}>
            Options <Icon name="chevronDown" size={14} />
          </button>
        }>
          <Show when={boardNote()}>{note => <div class="figure-source" style="flex:none" role="status">{note()}</div>}</Show>
          <div class="figure-scroll">
            <div class="ivis" classList={{ "figure-page": x().content.type === "html" }} ref={node => reader = node}>
              <Switch>
                <Match when={x().content.type === "html"}>
                  <Show when={taken()} fallback={
                    <EnlargedPage board={x()} reload={reload()} again={() => setReload((n) => n + 1)} body={() => reader!} title={title()} close={close} view={looked}
                      was={{ w: result()?.width || body.clientWidth, h: result()?.height || natural() || DEFAULT_HEIGHT }} />
                  }>{(p) => <TakenPage page={p()} />}</Show>
                </Match>
                <Match when={x().content.type === "markdown"}>
                  <div ref={(el) => onMount(() => fillView(reader!.parentElement!, el, { w: body.clientWidth, h: natural() ?? body.clientHeight }))}><Markdown text={(x().content as { markdown: string }).markdown} /></div>
                </Match>
              </Switch>
            </div>
          </div>
        </FigureView>
      }</Show>
    </figure>
  );
}

/** A page's address with the colours of the figure it sits in, and why it can't be had. */
function pageOf(props: { board: Whiteboard; reload: number; body: () => HTMLDivElement }, open: () => boolean, look: Record<string, string> = {}) {
  const at = () => `${boardKey(props.board)}#${props.reload}`;
  const [src] = createResource(
    () => (open() ? `${at()}#${resolvedTheme()}#${prefs.fontSize}` : null),
    async () => {
      // The root theme attribute is applied by a separate effect. Sampling
      // synchronously here can bake the previous theme's ink into this page.
      await Promise.resolve();
      // The page gets the colours of the card it sits in (see lib/visualFrame.ts).
      const card = props.body().closest<HTMLElement>(".ivis") ?? props.body();
      return htmlFrameSrc(props.board, { ...visualQuery(card, resolvedTheme()), ...look });
    },
  );
  const frame = createMemo(() => {
    const url = open() && !src.error ? src() : undefined;
    return url ? { url, at: at() } : null;
  }, null, { equals: (a, b) => a?.url === b?.url && a?.at === b?.at });
  const failed = () => {
    const why = src.error && String((src.error as Error)?.message ?? src.error);
    return why ? { note: why, retry: true } : null;
  };
  return { frame, failed };
}

/** A page that drew nothing, and what the browser said about its code. */
const noDrawing = (errors?: string[]) => (errors?.length ? `Nothing was drawn: ${errors.join(", ")}.` : "Nothing was drawn.");
const STOPPED = "This visual tried to open another page, so it was stopped.";

/** Whatever drew it: `width` when the body's width changes, now and until cleaned up. */
function widthOf(body: () => HTMLElement) {
  const [width, setWidth] = createSignal(0);
  onMount(() => {
    const el = body(), read = () => setWidth(el.clientWidth || 0);
    const ro = new ResizeObserver(read);
    ro.observe(el);
    read();
    onCleanup(() => ro.disconnect());
  });
  return width;
}

/**
 * A page on the whole window (lib/visualFit.ts `filled`): laid out for the room it has there, all that is in it bigger.
 * `place` stands in the middle of the view, as big as the page is drawn.
 */
function fillWindow(place: HTMLElement, was: Size, need?: number) {
  const view = place.closest<HTMLElement>(".figure-scroll")!, pad = getComputedStyle(view);
  const room = (): Size => ({ w: view.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight), h: view.clientHeight - parseFloat(pad.paddingTop) - parseFloat(pad.paddingBottom) });
  let fit = filled(was, room(), need), guard = sizeGuard(0), size = "";
  const [at, setAt] = createSignal(fit.layout());
  const [frame, setFrame] = createSignal(0);
  const [height, setHeight] = createSignal(0);
  // Not seen before it has settled there: nothing moves under the eye.
  const [settled, setSettled] = createSignal(false);
  const wait = setTimeout(() => setSettled(true), 300);
  onCleanup(() => clearTimeout(wait));
  /** Laid out anew: a page sized to its window has this view for one. */
  const lay = () => batch(() => {
    const next = fit.layout();
    guard = sizeGuard(next.height);
    setAt(next);
    setFrame(next.height);
    setHeight((h) => Math.min(h || was.h, next.height));
  });
  lay();
  const ro = new ResizeObserver(() => {
    const now = room(), key = `${now.w} ${now.h}`;
    if (size && size !== key) {
      fit = filled(was, now, need);
      lay();
    }
    size = key;
  });
  ro.observe(view);
  onCleanup(() => ro.disconnect());
  createEffect(() => {
    // Whole pixels, or its last line is cut in half. (Less than one too many is no reason to scroll.)
    const whole = (size: number, most: number) => (size < most + 1 ? Math.min(Math.ceil(size), most) : Math.ceil(size));
    place.style.width = `${whole(at().width * at().scale, room().w)}px`;
    place.style.height = `${whole(height() * at().scale, room().h)}px`;
  });
  return {
    at,
    settled,
    /** What the page said of its layout. */
    said(d: Drawing) {
      const other = fit.more(d);
      if (other) lay();
      if (other === true) return;
      if (!laidOutAt(d, at().width)) return;
      const next = guard.next(d.height);
      batch(() => {
        if (next) setFrame(next.frame), setHeight(next.shown);
        setSettled(true);
      });
    },
    frame,
    style: (): JSX.CSSProperties => ({ width: `${at().width}px`, height: `${frame()}px`, transform: `scale(${at().scale})` }),
  };
}

/** The page of a visual in the chat, while it is on the whole window. */
interface Page {
  /** It is drawn and can be moved as it is: an engine that would load it anew draws a copy instead. */
  moves: () => boolean;
  to: (place: HTMLElement) => void;
  back: () => void;
}
type Movable = Element & { moveBefore?: (node: Node, before: Node | null) => void };

function TakenPage(props: { page: Page }) {
  let place!: HTMLDivElement;
  onMount(() => props.page.to(place));
  return <div class="ivis-room" ref={place} />;
}

/**
 * A visual's page in a sandboxed frame (scripts only inside it; no origin of
 * its own, no popups, no top navigation, no network), as tall as it is: the
 * chat scrolls, never the frame. What it says about its layout decides how it is
 * laid out (lib/visualFit.ts layoutFor), never whether it is shown.
 */
function HtmlVisual(props: { board: Whiteboard; live: boolean; reload: number; body: () => HTMLDivElement; title: string; overdue: boolean; enlarge: (el: HTMLElement) => void; tapped: () => void; drawn: (r: Result) => void; viewed: (view?: string) => void; hold: (page?: Page) => void; close: () => void }) {
  let box!: HTMLDivElement;
  const key = () => boardKey(props.board);
  const chat = useContext(VisualPlacement);
  const column = widthOf(props.body);
  const [need, setNeed] = createSignal<number>();
  const layout = createMemo(() => layoutFor(need(), column()));
  // The frame's own height, and how much of it is the page's (lib/visualFrame.ts sizeGuard).
  const [tall, setTall] = createSignal(DEFAULT_HEIGHT);
  const [height, setHeight] = createSignal(DEFAULT_HEIGHT);
  const [drawing, setDrawing] = createSignal<Drawing>();
  const [errors, setErrors] = createSignal<string[]>();
  const [ready, setReady] = createSignal(false);
  // It loaded and drew nothing, or never loaded.
  const [over, setOver] = createSignal<"blank" | "failed">();
  const [stopped, setStopped] = createSignal(false);
  createEffect(on([key, () => props.reload], () => setStopped(false), { defer: true }));
  createEffect(on(key, () => setNeed(undefined), { defer: true }));
  const { frame, failed } = pageOf(props, () => props.live && !stopped());
  let wants = widthNeed();
  createEffect(() => {
    const d = drawing(), at = layout().width;
    if (!d || !at) return;
    // Drawn before a resize, or before it got the width it asked for: a new report is on its way. Once its
    // time is up, whatever drew is shown.
    if (!laidOutAt(d, at) && !over() && !untrack(ready)) return;
    if (!d.content) {
      if (untrack(ready)) return;
      const t = setTimeout(() => setOver("blank"), EMPTY_MS);
      return onCleanup(() => clearTimeout(t));
    }
    const more = laidOutAt(d, at) ? wants.more(d, at) : undefined;
    if (more) setNeed(more);
    // Taken for blank until now: seen at once, and it settles at the width it asked for in view.
    if (!more || over()) setReady(true);
  });
  // On the whole window: its own layout there, while the chat keeps what it knew of it.
  const [big, setBig] = createSignal<ReturnType<typeof fillWindow>>();
  let leave = () => {};
  props.hold({
    moves: () => "moveBefore" in Element.prototype && ready() && !stopped() && !drawing()?.fill,
    to: (place) => createRoot((dispose) => {
      // The size it has there comes first: moved before that, it would be laid out twice.
      setBig(fillWindow(place, { w: layout().width, h: height() }, need()));
      (place as Movable).moveBefore!(box, null);
      leave = dispose;
    }),
    back: () => {
      const body = props.body() as Movable;
      body.moveBefore!(box, body.firstChild);
      leave();
      setBig(undefined);
      // What was chosen there may be taller or shorter than what was here before.
      props.tapped();
    },
  });
  onCleanup(() => {
    props.hold();
    if (!untrack(big)) return;
    leave();
    box.remove();
  });
  createEffect(() => {
    if (big()) return;
    const d = drawing(), { width, scale } = layout();
    if (stopped()) props.drawn({ state: "failed", note: STOPPED });
    else if (failed()) props.drawn({ state: "failed", ...failed()! });
    else if (ready() && d && (laidOutAt(d, width) || over())) props.drawn({ state: "drawn", width, height: height(), scale, errors: errors(), passing: !laidOutAt(d, width) });
    else if (!ready() && over() === "blank") props.drawn({ state: "blank", width, errors: errors() });
    else if (!ready() && (over() || (props.overdue && props.live && !frame()))) props.drawn({ state: "failed", note: "This didn’t load." });
  });
  const size = (): JSX.CSSProperties => {
    if (big()) return big()!.style();
    const { width, scale } = layout();
    return { height: `${height()}px`, ...(width > column() ? { width: `${width}px` } : {}), ...(scale < 1 ? { transform: `scale(${scale})` } : {}) };
  };
  return (
    <>
      <div ref={box} class="ivis-frame-box" classList={{ ready: ready() && (!big() || big()!.settled()), small: !big() && layout().scale < 1 }} style={size()}>
        <Show when={frame()} keyed>
          {(f) => {
            // One guard per page: a prop expression would be read (and the guard made anew) per message.
            const guard = sizeGuard(DEFAULT_HEIGHT);
            wants = widthNeed();
            setTall(DEFAULT_HEIGHT);
            setHeight(DEFAULT_HEIGHT);
            setDrawing(undefined);
            setErrors(undefined);
            setReady(false);
            setOver(undefined);
            props.viewed(undefined);
            let limit = setTimeout(() => setOver("failed"), LOAD_MS);
            const loaded = () => {
              clearTimeout(limit);
              limit = setTimeout(() => setOver("blank"), DEADLINE_MS);
            };
            onCleanup(() => clearTimeout(limit));
            const onSize = (d: Drawing) => {
              if (untrack(big)) {
                if (d.content) setReady(true);
                return untrack(big)!.said(d);
              }
              // Once drawn, a moment with nothing in it (a page redrawing itself) takes nothing away.
              if (!d.content && untrack(ready)) return;
              const next = guard.next(d.height);
              batch(() => {
                if (next) setTall(next.frame), setHeight(next.shown);
                setDrawing(d);
              });
            };
            return <VisualFrame boardKey={key()} url={f.url} title={props.title} theme={resolvedTheme()} tall={big() ? big()!.frame() : tall()} room={big()?.at().height} onSize={onSize} onView={props.viewed}
              onHand={(tap) => { if (untrack(big)) return; handled(props.body()); chat?.hand(); if (tap) props.tapped(); }} onError={(text) => setErrors((all = []) => [...all, text].slice(0, 3))}
              close={() => untrack(big) && props.close()} onNavigated={() => setStopped(true)} onLoaded={loaded} />;
          }}
        </Show>
      </div>
      <Show when={!ready()}>
        <div class="ivis-wait" aria-hidden="true">
          <Show when={props.live} fallback={<Icon name="board" size={18} />}>
            <Tessellate size={8} />
          </Show>
        </div>
      </Show>
      {/* Too small to read or use, it is a picture of the page: a tap enlarges it. */}
      <Show when={ready() && layout().scale < READABLE}>
        <button type="button" class="ivis-zoom" aria-label={`Enlarge “${props.title}”`} onClick={(e) => props.enlarge(e.currentTarget)} />
      </Show>
    </>
  );
}

/** A copy for the whole window: of a page that isn't drawn in the chat now, or can't be moved out of it as it is. */
function EnlargedPage(props: { board: Whiteboard; reload: number; again: () => void; body: () => HTMLDivElement; title: string; close: () => void; view?: string; was: Size }) {
  let place!: HTMLDivElement;
  const [fill, setFill] = createSignal<ReturnType<typeof fillWindow>>();
  const [drawing, setDrawing] = createSignal<Drawing>();
  const [errors, setErrors] = createSignal<string[]>();
  const [loaded, setLoaded] = createSignal(false);
  const [stopped, setStopped] = createSignal(false);
  // A slot of its own: its deadline counts from when it opened. Then it is shown whatever it said.
  const [late, setLate] = createSignal(false);
  const t = setTimeout(() => setLate(true), DEADLINE_MS);
  onCleanup(() => clearTimeout(t));
  createEffect(on(() => `${boardKey(props.board)}#${props.reload}`, () => setStopped(false), { defer: true }));
  const { frame, failed } = pageOf(props, () => !stopped() && !!fill(), { full: "1" });
  const trouble = () => (stopped() ? { note: STOPPED, retry: true } : failed());
  const ready = () => !!drawing()?.content || (loaded() && late());
  const blank = () => late() && loaded() && drawing()?.content === false;
  onMount(() => setFill(fillWindow(place, untrack(() => props.was))));
  return (
    <>
      <Show when={trouble() || (blank() && { note: noDrawing(errors()), retry: true })}>{(why) =>
        <div class="ivis-line" role="note">
          <span>{why().note}</span>
          <Show when={why().retry}><button type="button" class="link-btn" onClick={props.again}>Try again</button></Show>
        </div>
      }</Show>
      <div class="ivis-room" ref={place} hidden={!!trouble()}>
        <div class="ivis-frame-box" classList={{ ready: ready() }} style={fill()?.style()}>
          <Show when={frame()} keyed>
            {(f) => {
              setDrawing(undefined);
              setErrors(undefined);
              setLoaded(false);
              return <VisualFrame boardKey={boardKey(props.board)} url={f.url} title={props.title} theme={resolvedTheme()} view={props.view} tall={fill()!.frame()} room={fill()!.at().height} eager
                onSize={(d) => { fill()!.said(d); setDrawing(d); }} onError={(text) => setErrors((all = []) => [...all, text].slice(0, 3))} close={props.close} onNavigated={() => setStopped(true)} onLoaded={() => setLoaded(true)} />;
            }}
          </Show>
          <Show when={!ready()}>
            <div class="ivis-wait" aria-hidden="true"><Tessellate size={8} /></div>
          </Show>
        </div>
      </div>
    </>
  );
}

/**
 * The frame itself. Its window is registered for size messages as soon as it
 * is in the page (before its document can run). Count document loads, not
 * messages: a second load in the same window means the frame navigated itself.
 * A row moved out and back gets a new window and loads our URL again.
 *
 * Lazy loading lets the browser lay out the frame before the page draws.
 * Otherwise an offscreen chart can start at zero width and its resize
 * observer may not run again until it comes on screen. The full view (`eager`)
 * is on screen by definition and loads at once: in the phone app a lazy frame
 * may never start there, and the full view would stay empty.
 */
function VisualFrame(props: { boardKey: string; url: string; title: string; theme: string; view?: string; tall?: number; room?: number; eager?: boolean; onSize: (d: Drawing) => void; onHand?: (tap: boolean) => void; onView?: (view: string) => void; onError?: (text: string) => void; close?: () => void; onNavigated: () => void; onLoaded?: () => void }) {
  onCleanup(markLoading(props.boardKey));
  agentFrame();
  let el!: HTMLIFrameElement;
  const word = newWord();
  let loads = 0;
  const [loaded, setLoaded] = createSignal(false);
  // How much of the window it has, in its own pixels: a number, and nothing else is told to a page (measure.js).
  createEffect(on(() => loaded() && (props.room ?? 0), (height, was) => {
    if (height !== false && height !== (was || 0)) el.contentWindow?.postMessage({ tessera: "full", height }, "*");
  }));
  let win: Window | null = null;
  let stop = () => {};
  const attach = () => {
    const w = el.contentWindow;
    if (!w || w === win) return;
    stop();
    win = w;
    loads = 0;
    stop = watchFrame(w, {
      word,
      size: props.onSize,
      hand: props.onHand,
      // As if it had been pressed in the app, with the keyboard on this frame.
      key: ({ key, code, ctrlKey, metaKey, altKey, shiftKey }) => {
        if (document.activeElement === el) el.dispatchEvent(new KeyboardEvent("keydown", { key, code, ctrlKey, metaKey, altKey, shiftKey, bubbles: true, cancelable: true }));
      },
      keyboard: (pressed, typing) => answered(el, pressed, typing),
      view: props.onView,
      error: props.onError,
      escape: () => { if (document.activeElement === el) props.close?.(); },
    });
  };
  onMount(() => {
    attach();
    onCleanup(guardKeyboard(el));
  });
  onCleanup(() => stop());
  return (
    <iframe
      loading={props.eager ? "eager" : "lazy"}
      ref={(node) => {
        el = node;
        // For the first script in the page, ours (assets/board-lib/keys.js). Not in the address: a web
        // browser would send what the page said about its view out with it.
        el.name = props.view ? `${word} ${props.view}` : word;
        // Set the URL while detached. There is no initial about:blank load
        // event to count, and a later about:blank navigation still counts.
        el.src = props.url;
      }}
      class="ivis-frame"
      title={props.title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow=""
      style={{ "color-scheme": props.theme, height: props.tall && `${props.tall}px` }}
      onLoad={(event) => {
        if (!event.isTrusted) return;
        attach();
        const own = webAccess ? HOST_LOADS : 1;
        if (++loads > own) props.onNavigated();
        else if (loads === own) setLoaded(true), props.onLoaded?.();
      }}
    />
  );
}

/** A content the figure waits for: a quiet mark until the figure's deadline has passed. */
function Pending(props: { overdue?: boolean; late?: (r: Result) => void }) {
  createEffect(() => { if (props.overdue) props.late?.({ state: "failed", note: "This didn’t load." }); });
  return <div class="ivis-wait"><Tessellate size={8} /></div>;
}

/** A picture's bytes as an address, once they are here. */
const pictureSrc = ({ content: c }: Whiteboard) => (c.type === "image" && c.data ? `data:${c.mime};base64,${c.data}` : "");
const viewPicture = (board: Whiteboard) => openViewer([{ src: pictureSrc(board), alt: board.title }]);

/** `shown`: the size the picture takes at this width when it isn't held to a frame. */
function ImageVisual(props: { board: Whiteboard; body: () => HTMLElement; overdue: boolean; late: (r: Result) => void; shown: (w: number, h: number) => void }) {
  const src = () => pictureSrc(props.board);
  const column = widthOf(props.body);
  const [own, setOwn] = createSignal<Size>();
  createEffect(() => {
    const size = own(), w = column();
    if (!size?.w || !w) return;
    const scale = Math.min(1, w / size.w, 560 / size.h);
    props.shown(size.w * scale, size.h * scale);
  });
  return (
    <Show when={src()} fallback={<Pending overdue={props.overdue} late={props.late} />}>
      <button type="button" class="ivis-image" aria-label={`View “${props.board.title}”`} onClick={() => viewPicture(props.board)}>
        <img src={src()} alt={props.board.title} onLoad={({ currentTarget: img }) => setOwn({ w: img.naturalWidth, h: img.naturalHeight })} onError={() => props.late({ state: "failed", note: "This picture couldn’t be drawn.", retry: false })} />
      </button>
    </Show>
  );
}

/** An earlier showing of a visual that was updated since: one quiet line, and a tap leads to where it is drawn now. */
export function VisualMoved(props: { board: Whiteboard; to: string }) {
  const chat = useContext(VisualPlacement);
  const go = (e: MouseEvent) => {
    const page = (e.currentTarget as HTMLElement).closest(".transcript");
    const target = page?.querySelector<HTMLElement>(`[data-place="${CSS.escape(props.to)}"]`) ?? page?.querySelector<HTMLElement>(".transcript-end");
    if (target) chat?.show(target);
  };
  return (
    <button type="button" class="ivis-moved" onClick={go}>
      <Icon name={BOARD_KIND[kindOf(props.board)].icon} size={14} />
      <span class="ivis-moved-text">{props.board.title}</span>
      <span class="ivis-moved-to">updated below</span>
      <Icon name="arrowDown" size={14} />
    </button>
  );
}

/**
 * A visual saved as a file. The agent's page runs only inside a sandboxed
 * frame of a small page of ours: scripts, and nothing else (no origin of its
 * own, no top navigation, no popups, no forms, no downloads). Our page has no
 * script of its own; its policy, which the frame's page inherits (so it lets
 * that page's inline scripts run), allows no network and no other page in the
 * frame, so opened in a browser it reaches nothing either: a script or a
 * refresh trying to leave is refused. Libraries it took from the app aren't
 * included.
 */
function standalonePage(html: string, title: string): string {
  const csp =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";
  const root = getComputedStyle(document.documentElement);
  const v = (t: string) => root.getPropertyValue(t).trim();
  const vars = `--tessera-bg:${v("--raised") || "#fff"};--tessera-fg:${v("--text") || "#111"};--tessera-muted:${v("--muted")};--tessera-accent:${v("--accent")};--tessera-surface:${v("--sunken")};--tessera-border:${v("--hairline-strong")};--tessera-c1:var(--tessera-accent);--tessera-fs:15px`.replace(/[<>{}]/g, "");
  const name = title.replace(/[<&"]/g, "");
  const style = `:root{color-scheme:${resolvedTheme()};${vars}}html,body{margin:0;background:var(--tessera-bg);color:var(--tessera-fg);font:15px/1.5 system-ui,sans-serif}`;
  const policy = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer">`;
  const page = `<!doctype html><html><head>${policy}<meta name="viewport" content="width=device-width,initial-scale=1"><style>${style}</style></head><body>${html}</body></html>`;
  // In an attribute: only & and " need escaping there.
  const doc = page.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<!doctype html><html><head>${policy}<meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><style>${style}html,body{height:100%}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe sandbox="allow-scripts" title="${name}" srcdoc="${doc}"></iframe></body></html>`;
}
