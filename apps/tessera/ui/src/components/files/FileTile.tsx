// A text file from a chat, read in a tile (lib/fileOpen.ts opens it): the
// file as it is (TextView: find, line numbers for code and logs, wrap), a
// Markdown file drawn as a page, a .csv as its table. Read only: the file stays as the chat has
// it. Copying into shared notes leaves the file alone. The tile lives on this device
// only (other devices open the file from the chat themselves).
import { For, Match, Show, Suspense, Switch, createEffect, createResource, createSignal, lazy, onCleanup, untrack } from "solid-js";
import { isDesktopApp } from "../../lib/native";
import { OPEN_LABEL, loadText, openFileWindow, openPlaces, openWithApp, saveFile, type ViewFile } from "../../lib/fileOpen";
import { saveAsNote } from "../../lib/fileNote";
import { humanBytes } from "../../lib/images";
import { keepReading } from "../../lib/readAt";
import { partWords } from "../../lib/readText";
import { setDrawerOpen, toast } from "../../lib/ui";
import { copyText, touchUi } from "../../lib/util";
import { closePane, registerComposer, workspace } from "../../lib/workspace";
import { FileIcon } from "./FileIcon";
import { Markdown } from "../chat/Markdown";
import { Icon, Tessellate } from "../icons";
import { usePane } from "../PaneContext";
import { FullScreenButton } from "../FullScreenButton";
import { TileMenu, TileName, fullScreenRow } from "../TileName";
import { openMenu, type MenuItem } from "../primitives";
import { ALT, MOD } from "../TopBar";
import { FindBar } from "../FindBar";
import { onPaneAction } from "../../lib/bus";
import { pageFinder } from "../../lib/find";
import type { TableHandle } from "./CsvTable";
import type { TextViewHandle } from "./TextView";
import { NewTileButton, newInHeader } from "../NewMenu";
import { COPY_INTO_NOTES, COPY_INTO_NOTES_HELP, askItem } from "./fileMenu";

const TextView = lazy(() => import("./TextView"));
const CsvTable = lazy(() => import("./CsvTable"));

const MARKDOWN = /\.(md|markdown)$/i;
const TABLE = /\.(csv|tsv)$/i;
/** Tables and data read better unwrapped. */
const NO_WRAP = /\.(csv|tsv|json|jsonl)$/i;

export function FileTile(props: { paneId: string }) {
  const pane = usePane();
  let tile!: HTMLDivElement;
  const file = (): ViewFile => {
    const c = workspace.panes[props.paneId]?.content;
    return c?.type === "file" ? c.file : { name: "File" };
  };
  const [text] = createResource(
    () => file(),
    (f) => {
      // A private chat's file whose text wasn't kept: open it from the chat again.
      if (f.text === undefined && !f.id) return Promise.reject(new Error("This file isn't here any more. Open it again from its chat."));
      return loadText(f);
    },
  );
  const [wrap, setWrap] = createSignal(!NO_WRAP.test(file().name));
  const md = () => MARKDOWN.test(file().name);
  const table = () => TABLE.test(file().name);
  /** Where one was reading before a reload, or before the tile was closed and brought back. */
  let was = untrack(() => {
    const c = workspace.panes[props.paneId]?.content;
    return c?.type === "file" ? c.at : undefined;
  });
  const [source, setSource] = createSignal(!!was?.source);
  const [view, setView] = createSignal<TextViewHandle>();
  const [sheet, setSheet] = createSignal<TableHandle>();
  /** How many rows the table has. */
  const [rows, setRows] = createSignal<number>();
  const touch = touchUi();
  const size = () => {
    const t = text();
    const n = file().size ?? (t !== undefined ? new TextEncoder().encode(t).length : undefined);
    return n !== undefined ? humanBytes(n) : "";
  };
  const lines = () => {
    const t = text(), { from, of } = file();
    if (t === undefined) return "";
    if (table() && shown() && from === undefined) return rows() === undefined ? "" : `${rows()!.toLocaleString()} ${rows() === 1 ? "row" : "rows"}`;
    let n = 1;
    for (let i = t.indexOf("\n"); i >= 0 && i < t.length - 1; i = t.indexOf("\n", i + 1)) n++;
    return (from !== undefined && partWords(from, n, of)) || `${n.toLocaleString()} ${n === 1 ? "line" : "lines"}`;
  };
  const shown = () => (md() || table()) && !source();
  /** The Markdown page as it is drawn. */
  const [page, setPage] = createSignal<HTMLDivElement>();
  createEffect(() => {
    const it = !shown() ? view() : md() ? page() : sheet();
    if (it) onCleanup(registerComposer(props.paneId, () => it.focus({ preventScroll: true })));
  });

  const copyAll = async () => {
    const t = text();
    if (t !== undefined && (await copyText(view()?.text() ?? t))) toast({ level: "success", message: "Copied" });
  };
  // Finding in the page as it is drawn. The text and a table find by themselves.
  const [finding, setFinding] = createSignal(0);
  const find = () => (!shown() ? view()?.find() : md() ? setFinding(finding() + 1) : sheet()?.find());
  const handle = (h: TextViewHandle) => {
    setView(h);
    if (was) h.show(was);
    was = undefined;
  };
  /** The page or the table: what scrolls. */
  const drawn = () => (!shown() ? undefined : md() ? page() : sheet()?.page);
  createEffect(() => {
    const box = drawn(), to = was;
    if (!box || !to) return;
    was = undefined;
    // (It may take a moment to be as long as it was, and a long table shows more rows on a press.)
    const go = (tries: number) => {
      box.scrollTo(to.left, to.top);
      if (!tries || box.scrollTop >= to.top - 1) return;
      box.querySelector<HTMLElement>(".file-table-more")?.click();
      requestAnimationFrame(() => go(tries - 1));
    };
    go(30);
  });
  keepReading(props.paneId, () => tile, () => {
    const box = drawn(), at = box ? { top: box.scrollTop, left: box.scrollLeft } : view()?.at();
    return at && { ...at, source: source() };
  });
  onCleanup(onPaneAction(props.paneId, (a) => {
    if (a === "find" && text.state === "ready") return find(), true;
    if (a === "line" && view()) return view()!.goToLine(), true;
  }));
  const menu = (anchor: HTMLElement) => {
    const f = file();
    const can = openPlaces(f);
    const ready = text.state === "ready";
    const items: MenuItem[] = [];
    if (ready) {
      items.push({ label: "Find", icon: "search", hint: touch ? undefined : `${MOD} F`, onSelect: find });
      if (!shown() && view()?.numbered) items.push({ label: "Go to line…", icon: "hash", hint: touch ? undefined : `${MOD} ${ALT} G`, onSelect: () => view()!.goToLine() });
      if (md() || table()) items.push({ label: md() ? "Show the Markdown source" : "Show the text", icon: "variable", checked: source(), onSelect: () => setSource(!source()) });
      if (!shown()) items.push({ label: "Wrap long lines", checked: wrap(), onSelect: () => setWrap(!wrap()) });
      items.push({ separator: true });
      items.push({ label: "Copy all", icon: "copy", onSelect: () => void copyAll() });
      items.push(...askItem(f));
      items.push({ label: COPY_INTO_NOTES, icon: "note", description: COPY_INTO_NOTES_HELP, onSelect: () => void saveAsNote(f, text()) });
    }
    if (can.window || can.app) items.push({ separator: true });
    if (can.window) items.push({ label: OPEN_LABEL.window, icon: "appWindow", onSelect: () => void openFileWindow(f) });
    if (can.app) items.push({ label: OPEN_LABEL.app, icon: "external", onSelect: () => void openWithApp(f) });
    if (f.id || (f.text !== undefined && f.from === undefined)) items.push({ label: "Save", icon: "download", onSelect: () => void saveFile(f) });
    items.push({ separator: true });
    items.push(...fullScreenRow(pane), { label: "Close tile", icon: "x", hint: workspace.mode() === "tile" ? `${ALT} W` : undefined, onSelect: () => closePane(props.paneId) });
    openMenu(anchor, items, "bottom-end", { class: "ux-know-menu", within: anchor.closest(".pane") });
  };

  return (
    <div ref={tile} class="board file-tile">
      <Show when={finding() && shown() && md() ? page() : undefined}>
        {(page) => <FindBar tile={tile} label="Find in file" finder={pageFinder(page())} asked={finding()} close={() => setFinding(0)} />}
      </Show>
      <header
        class="pane-head board-head"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button, input, a, [data-nodrag]")) return;
          pane.startDrag(e);
        }}
      >
        <Show when={pane.showMenuButton()}>
          <button type="button" class="icon-btn head-menu" data-keep-focus aria-label="Open sidebar" onClick={() => setDrawerOpen(true)}>
            <Icon name="menu" />
          </button>
        </Show>
        <Show when={(workspace.mode() === "mobile" && pane.count() > 1) || (workspace.mode() === "dual" && pane.count() > 2)}>
          <div class="page-dots" aria-label={`Tile ${pane.index() + 1} of ${pane.count()}`}>
            <For each={Array.from({ length: pane.count() })}>{(_, i) => <i classList={{ on: i() === pane.index() }} />}</For>
          </div>
        </Show>
        <div class="head-title">
          <span class="board-kind" aria-hidden="true">
            <FileIcon name={file().name} size={15} />
          </span>
          <div class="title-stack">
            <div class="title-line">
              <TileName name={file().name} title={file().path ? `${file().name} · on the server at ${file().path}` : undefined} menu={menu} />
            </div>
            <span class="head-sub board-sub">
              <Show when={size()}>
                <span>{size()}</span>
              </Show>
              <Show when={lines()}>
                <Show when={size()}>
                  <span class="dot-sep" aria-hidden="true">
                    ·
                  </span>
                </Show>
                <span class="sub-text">{lines()}</span>
              </Show>
            </span>
          </div>
        </div>
        <div class="head-controls">
          <Show when={text.state === "ready"}>
            <button type="button" class="icon-btn board-act" aria-label="Find in file" data-tip="Find" onClick={find}>
              <Icon name="search" size={15} />
            </button>
          </Show>
          <TileMenu label="File options" menu={menu} />
          <FullScreenButton />
          <button type="button" class="icon-btn head-close" aria-label="Close tile" data-tip="Close tile (the file stays in the chat)" data-kbd={`${ALT} W`} onClick={() => closePane(props.paneId)}>
            <Icon name="x" size={15} />
          </button>
          <Show when={newInHeader() && pane.showMenuButton()}><NewTileButton /></Show>
        </div>
      </header>
      <div class="board-body file-body">
        <Switch>
          <Match when={text.state === "pending" || text.state === "unresolved"}>
            <div class="board-loading">
              <Tessellate size={10} />
            </div>
          </Match>
          <Match when={text.state === "errored"}>
            <div class="board-loading file-error">
              <Icon name="file" size={20} />
              <span>{String((text.error as { message?: string })?.message ?? text.error)}</span>
              <span class="file-error-actions">
                <Show when={file().id}>
                  <button type="button" class="btn btn-sm" onClick={() => void saveFile(file())}>
                    <Icon name="download" size={14} /> Save
                  </button>
                </Show>
                <Show when={openPlaces(file()).app && file().id}>
                  <button type="button" class="btn btn-sm" onClick={() => void openWithApp(file())}>
                    <Icon name="external" size={14} /> {isDesktopApp ? "Open with its app" : "Open"}
                  </button>
                </Show>
              </span>
            </div>
          </Match>
          <Match when={shown() && md()}>
            <div class="file-md" data-swipe="" tabIndex={-1} ref={setPage}>
              <Markdown text={text()!} />
            </div>
          </Match>
          <Match when={shown()}>
            <Suspense fallback={<div class="board-loading"><Tessellate size={10} /></div>}>
              <CsvTable text={text()!} name={file().name} handle={setSheet} counted={setRows} />
            </Suspense>
          </Match>
          <Match when={text.state === "ready"}>
            <Suspense
              fallback={
                <div class="board-loading">
                  <Tessellate size={10} />
                </div>
              }
            >
              <TextView text={text()!} name={file().name} first={file().from} line={file().line} wrap={wrap()} touch={touch} handle={handle} />
            </Suspense>
          </Match>
        </Switch>
      </div>
    </div>
  );
}
