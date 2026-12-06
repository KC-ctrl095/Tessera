// A visual drawn right in the chat, where the agent showed it: a chart or a
// diagram (HTML in a sandboxed frame, sized to its content), notes or a
// picture. Full width of the message column, with a few small actions: full
// screen (its tile), save, and more one step deeper. Frames exist only near
// the visible part of the chat, so long chats with many visuals stay light;
// their last height is kept, so nothing jumps when they come back.
import { Match, Show, Switch, createEffect, createMemo, createResource, createSignal, on, onCleanup, onMount, type Accessor } from "solid-js";
import type { Tokens } from "marked";
import type { Item } from "../../lib/transcript";
import { state, type SessionState } from "../../lib/store";
import { lexBlocks } from "../../lib/markdown";
import { hasVisualFence, isVisualFence } from "../../lib/mdstream";
import type { Whiteboard } from "../../proto/Whiteboard";
import { render } from "solid-js/web";
import { BOARD_KIND, askAboutBoard, confirmDeleteBoard, htmlFrameSrc, kindOf, WEB_NO_FRAMES } from "../../lib/boards";
import { resolvedTheme } from "../../lib/prefs";
import { saveBlob } from "../../lib/files";
import { boardCapture } from "../../lib/native";
import { canCaptureHere } from "../../lib/snapshot";
import { toast } from "../../lib/ui";
import { base64Blob, copyText, reducedMotion } from "../../lib/util";
import { openViewer } from "../../lib/viewer";
import { DEFAULT_HEIGHT, MAX_HEIGHT, guardKeyboard, knownHeight, rememberHeight, sizeGuard, visualQuery, watchCap, watchFrame, watchNear } from "../../lib/visualFrame";
import { inlineCalls, needBoardContent, type Placement } from "../../lib/visuals";
import { focusPane, openBoard, workspace } from "../../lib/workspace";
import { Markdown } from "../chat/Markdown";
import { Icon, Tessellate } from "../icons";
import { openMenu, type MenuItem } from "../primitives";
import "../../styles/visuals.css";

function boardId(text: string) {
  if (text.length > 256) return;
  // A bare id, or exactly one JSON field. Never a URL or markup.
  const hit = /^(wb_[a-z0-9]+)$|^\{\s*"id"\s*:\s*"(wb_[a-z0-9]+)"\s*\}$/.exec(text.trim());
  return hit?.[1] ?? hit?.[2];
}

function anchors(text: string, final: boolean) {
  if (!hasVisualFence(text)) return [];
  // The lexer can put the closing line break in a separate space token.
  return lexBlocks(text.replace(/\r\n?/g, "\n"))
    .filter((t, i, tokens) => isVisualFence(t, final || i < tokens.length - 1))
    .map(t => boardId((t as Tokens.Code).text));
}

const answerAnchors = new WeakMap<Item, ReturnType<typeof anchors>>();

/** One first anchor per board in the chat's answers, regardless of which rows are mounted. */
export function placementIndex(session: Accessor<SessionState>, items: Accessor<readonly Item[]>) {
  const eligible = () => inlineCalls(session())();
  const index = (scan: (add: (row: string, ids: ReturnType<typeof anchors>) => void) => void) => createMemo(() => {
    const allowed = eligible();
    const first = new Map<string, { row: string; at: number }>();
    if (allowed.size) scan((row, ids) => ids.forEach((id, at) => {
      if (id && allowed.has(id) && !first.has(id)) first.set(id, { row, at });
    }));
    return first;
  });
  const history = index(add => {
    for (const it of items()) {
      if (it.k !== "text") continue;
      let ids = answerAnchors.get(it);
      if (!ids) answerAnchors.set(it, (ids = anchors(it.text, true)));
      add(it.key, ids);
    }
  });
  const live = index(add => {
    const st = session().streaming;
    if (!st || st.author === "harness:completion" || st.content.some(p => p?.type === "tool_call")) return;
    st.content.forEach((p, i) => { if (p?.type === "text") add(`live:${i}`, anchors(p.text, st.ended)); });
  });
  return {
    board: (id: string) => eligible().has(id) ? state.boards[id] : undefined,
    anchor: (id: string) => history().get(id) ?? live().get(id),
  };
}

/** Attach only after Markdown inserts the slot into the chat. Dispose with the row. */
export function mountPlacedVisual(el: HTMLElement, placement: Placement, text: string, at: number | undefined, fallback: () => Node[]) {
  const id = boardId(text);
  const board = () => id ? placement.board(id) : undefined;
  const position = () => id && at !== undefined ? placement.position(id, at) : undefined;
  const callId = `placed:${id}`;
  if (at === undefined) {
    el.setAttribute("aria-busy", "true");
    return render(() => <InlineVisual callId={callId} board={board()} title="Visual" preview />, el);
  }
  return render(() => (
    <Show when={position() && board()} fallback={fallback()}>
      <Show when={position() === "first"} fallback={<VisualMoved board={board()!} latestCall={callId} placed />}>
        <InlineVisual callId={callId} board={board()} title="Visual" />
      </Show>
    </Show>
  ), el);
}

/** How long a frame stays after scrolling far away (a quick look back doesn't reload it). */
const KEEP_MS = 8000;
/** A page that never says its height is shown at the default after this long. */
const READY_MS = 1500;

export function InlineVisual(props: { callId: string; board?: Whiteboard; title: string; drawing?: boolean; preview?: boolean }) {
  let box!: HTMLElement;
  let body!: HTMLDivElement;
  const b = () => props.board;
  const kind = () => (b() ? kindOf(b()) : "html");
  const [near, setNear] = createSignal(false);
  const [live, setLive] = createSignal(false);
  const [reload, setReload] = createSignal(0);
  // The most of the chat's height it may take (lib/visualFrame.ts SCREEN_SHARE).
  const [cap, setCap] = createSignal(MAX_HEIGHT);
  onMount(() => {
    if (props.preview) {
      onCleanup(watchCap(box, setCap));
      return;
    }
    let off: ReturnType<typeof setTimeout> | undefined;
    const stop = watchNear(box, (n) => {
      setNear(n);
      clearTimeout(off);
      if (n) setLive(true);
      else off = setTimeout(() => setLive(false), KEEP_MS);
    });
    const unwatch = watchCap(box, setCap);
    onCleanup(() => {
      stop();
      unwatch();
      clearTimeout(off);
    });
  });
  createEffect(() => {
    const x = b();
    if (near() && x) needBoardContent(x.id);
  });

  const full = () => {
    const x = b();
    if (!x) return;
    const pane = openBoard(x.id);
    if (pane && workspace.mode() === "mobile") focusPane(pane);
  };
  const fileName = (ext: string) => `${(b()?.title ?? props.title).replace(/[^\w .-]+/g, "").trim() || "visual"}.${ext}`;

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
    const frame = body.querySelector("iframe");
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
      { label: "Full screen", icon: "maximize", onSelect: full },
      { label: "Save", icon: "download", onSelect: () => void save() },
      { label: "Ask about this", icon: "chat", description: "Mention it in the chat's message box", onSelect: () => void askAboutBoard(x, null) },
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

  return (
    <figure ref={box} class="ivis" classList={{ [`ivis-${kind()}`]: true, drawing: !b() && !props.preview }} style={{ "--ivis-cap": `${cap()}px` }} data-visual-call={props.callId} data-board={b()?.id}>
      <Show when={b() && !props.preview}>
        <div class="ivis-tools">
          <button type="button" class="icon-btn ivis-act" aria-label="Visual options" aria-haspopup="menu" data-tip="Visual options" onClick={(e) => more(e.currentTarget)}>
            <Icon name="more" size={16} />
          </button>
        </div>
      </Show>
      <div ref={body} class="ivis-body">
        <Show when={!props.preview || b()?.content.type === "html"} fallback={<div class="ivis-frame-box" style={{ height: `${Math.min(DEFAULT_HEIGHT, cap())}px` }} />}>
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
              <Match when={x().content.type === "html"}>
                <HtmlVisual board={x()} live={live()} reload={reload()} cap={cap()} body={() => body} title={x().title} />
              </Match>
              <Match when={x().content.type === "markdown"}>
                <Show
                  when={(x().content as { markdown: string }).markdown}
                  fallback={
                    <div class="ivis-wait">
                      <Tessellate size={8} />
                    </div>
                  }
                >
                  <div class="ivis-prose">
                    <Markdown text={(x().content as { markdown: string }).markdown} />
                  </div>
                </Show>
              </Match>
              <Match when={x().content.type === "image"}>
                <ImageVisual board={x()} />
              </Match>
            </Switch>
          )}
        </Show>
        </Show>
      </div>
      <Show when={b()}><figcaption class="ivis-title">{b()?.title}</figcaption></Show>
    </figure>
  );
}

/**
 * A visual's page in a sandboxed frame (scripts only inside it; no origin of
 * its own, no popups, no top navigation, no network), as tall as it says it
 * is within the caps (lib/visualFrame.ts): never more than most of the
 * chat's height, the rest scrolls inside the frame.
 */
function HtmlVisual(props: { board: Whiteboard; live: boolean; reload: number; cap: number; body: () => HTMLDivElement; title: string }) {
  const key = () => `${props.board.id}:${props.board.version}`;
  const width = () => props.body()?.clientWidth || 0;
  const [height, setHeight] = createSignal(DEFAULT_HEIGHT);
  const [ready, setReady] = createSignal(false);
  const [stopped, setStopped] = createSignal(false);
  // The height it had when last seen here; a new version starts from its own
  // remembered height, else where the last one was.
  onMount(() => {
    const h = knownHeight(key(), width());
    if (h) setHeight(h);
  });
  createEffect(
    on(
      key,
      (k) => {
        const h = knownHeight(k, width());
        if (h) setHeight(h);
        setReady(false);
        setStopped(false);
      },
      { defer: true },
    ),
  );
  const theme = () => resolvedTheme();
  // The page gets the colours of the card it sits in (see lib/visuals.ts).
  const card = () => props.body().closest<HTMLElement>(".ivis") ?? props.body();
  const [src] = createResource(
    () => (props.live && !stopped() ? `${key()}#${props.reload}#${theme()}` : null),
    async () => htmlFrameSrc(props.board, visualQuery(card(), theme())),
  );
  const frame = createMemo(() => {
    const url = props.live && !stopped() && !src.error ? src() : undefined;
    return url ? { url, at: `${key()}#${props.reload}` } : null;
  }, null, { equals: (a, b) => a?.url === b?.url && a?.at === b?.at });

  let raf = 0;
  let pending = 0;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    cancelAnimationFrame(raf);
    clearTimeout(readyTimer);
  });
  const sizeSink = () => {
    const guard = sizeGuard(height());
    return (raw: number) => {
      const h = guard.next(raw);
      setReady(true);
      if (h == null) return;
      pending = h;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setHeight(pending);
        rememberHeight(key(), pending, width());
      });
    };
  };

  const failed = () => (src.error ? String((src.error as Error)?.message ?? src.error) : null);
  return (
    <div class="ivis-frame-box" classList={{ ready: ready() }} style={{ height: `${Math.min(height(), props.cap)}px` }}>
      <Show
        when={!failed() && !stopped()}
        fallback={
          <div class="ivis-note" role="note">
            <Icon name={stopped() ? "shieldAlert" : "alertCircle"} size={18} />
            <span>{stopped() ? "This visual tried to open another page, so it was stopped." : failed() === WEB_NO_FRAMES ? "This visual shows in the Tessera app, not in a web browser." : failed()}</span>
            <Show when={failed() !== WEB_NO_FRAMES}>
              <button type="button" class="btn btn-sm" onClick={() => setStopped(false)}>
                Show it again
              </button>
            </Show>
          </div>
        }
      >
        <Show when={frame()} keyed>
          {(f) => {
            // One guard per page: a prop expression would be read (and the guard made anew) per message.
            const onSize = sizeSink();
            return (
              <VisualFrame
                url={f.url}
                title={props.title}
                theme={theme()}
                onSize={onSize}
                onLoad={() => {
                  clearTimeout(readyTimer);
                  readyTimer = setTimeout(() => setReady(true), READY_MS);
                }}
                onNavigated={() => setStopped(true)}
              />
            );
          }}
        </Show>
        <Show when={!ready()}>
          <div class="ivis-wait" aria-hidden="true">
            <Show when={props.live} fallback={<Icon name="board" size={18} />}>
              <Tessellate size={8} />
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}

/**
 * The frame itself. Its window is registered for size messages as soon as it
 * is in the page (before its document can run). Count document loads, not
 * messages: a second load in the same window means the frame navigated itself.
 * A row moved out and back gets a new window and loads our URL again.
 */
function VisualFrame(props: { url: string; title: string; theme: string; onSize: (h: number) => void; onLoad: () => void; onNavigated: () => void }) {
  let el!: HTMLIFrameElement;
  let loads = 0;
  let win: Window | null = null;
  let stop = () => {};
  const attach = () => {
    const w = el.contentWindow;
    if (!w || w === win) return;
    stop();
    win = w;
    loads = 0;
    stop = watchFrame(w, props.onSize);
  };
  onMount(() => {
    attach();
    onCleanup(guardKeyboard(el));
  });
  onCleanup(() => stop());
  return (
    <iframe
      ref={(node) => {
        el = node;
        // Set the URL while detached. There is no initial about:blank load
        // event to count, and a later about:blank navigation still counts.
        el.src = props.url;
      }}
      class="ivis-frame"
      title={props.title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow=""
      style={{ "color-scheme": props.theme }}
      onLoad={(event) => {
        if (!event.isTrusted) return;
        attach();
        if (++loads > 1) props.onNavigated();
        else props.onLoad();
      }}
    />
  );
}

function ImageVisual(props: { board: Whiteboard }) {
  const src = () => {
    const c = props.board.content;
    return c.type === "image" && c.data ? `data:${c.mime};base64,${c.data}` : "";
  };
  return (
    <Show
      when={src()}
      fallback={
        <div class="ivis-wait">
          <Tessellate size={8} />
        </div>
      }
    >
      <button type="button" class="ivis-image" aria-label={`View “${props.board.title}”`} onClick={() => openViewer([{ src: src(), alt: props.board.title }])}>
        <img src={src()} alt={props.board.title} />
      </button>
    </Show>
  );
}

/**
 * An earlier showing of a visual the agent updated later on: one quiet line
 * pointing to where it is drawn now (a board has one current version).
 */
export function VisualMoved(props: { board: Whiteboard; latestCall: string; placed?: boolean }) {
  let el!: HTMLDivElement;
  const go = () => {
    const root = el.closest(".transcript") ?? document;
    const target = root.querySelector<HTMLElement>(`[data-visual-call="${CSS.escape(props.latestCall)}"]`);
    target?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
  };
  return (
    <div ref={el} class="ivis-moved">
      <Icon name={BOARD_KIND[kindOf(props.board)].icon} size={13} />
      <span class="ivis-moved-text">
        “{props.board.title}” {props.placed ? "appears earlier" : "was updated further down"}
      </span>
      <button type="button" class="link-btn" onClick={go}>
        Show
      </button>
    </div>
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
