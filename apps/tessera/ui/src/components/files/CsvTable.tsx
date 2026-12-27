// A .csv or .tsv file read as the table it is (FileTile, FileWindow): its first rows, the next ones on a press, wide
// tables scroll sideways. A press on a column's name sorts by it, up, down, then as the file has it. Finding keeps the
// rows that have the words. The text itself is one press deeper, in the tile's menu.
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { csvRows, hasHead, numberColumns, sortRows, widest } from "../../lib/csv";
import { matcher, pageFinder, type FindQuery, type Finder } from "../../lib/find";
import { FindBar } from "../FindBar";
import { Icon } from "../icons";

const FIRST = 200;
/** The most columns that are drawn: every row has as many cells as the longest. */
const COLUMNS = 200;

export interface TableHandle {
  /** What scrolls. */
  page: HTMLElement;
  focus: () => void;
  find: () => void;
}

/** `counted`: how many rows it has, without the names on top, once all of it was read. */
export default function CsvTable(props: { text: string; name: string; handle: (h?: TableHandle) => void; counted?: (rows: number) => void }) {
  let page!: HTMLDivElement;
  const [max, setMax] = createSignal(FIRST);
  // A long file shows its beginning at once, and is read to its end right after.
  const [whole, setWhole] = createSignal(false);
  const data = createMemo(() => csvRows(props.text, whole() ? Infinity : FIRST));
  createEffect(() => {
    if (!data().more) return;
    const rest = setTimeout(() => setWhole(true), 60);
    onCleanup(() => clearTimeout(rest));
  });
  const head = () => hasHead(data().rows);
  const body = createMemo(() => (head() ? data().rows.slice(1) : data().rows));
  createEffect(() => { if (!data().more) props.counted?.(body().length); });
  const numbers = createMemo(() => numberColumns(body(), COLUMNS));
  const all = createMemo(() => widest(data().rows)), wide = () => Math.min(all(), COLUMNS);
  const rest = (row: string[]) => row.length > COLUMNS && `${(row.length - COLUMNS).toLocaleString()} more`;
  const cells = (row: string[]) => Array.from({ length: wide() }, (_, i) => row[i] ?? "");

  /** Fewer rows, or others, are no reason for the columns to move. A tile of another width is one. */
  const widths = (keep: boolean) => {
    const heads = [...page.querySelectorAll<HTMLElement>("th")], now = heads.map((th) => th.getBoundingClientRect().width);
    heads.forEach((th, i) => (th.style.minWidth = keep ? `${now[i]}px` : ""));
  };
  let held = 0;
  const hold = () => { held = page.clientWidth; widths(true); };
  onMount(() => {
    const size = new ResizeObserver(() => { if (held && held !== page.clientWidth) held = 0, widths(false); });
    size.observe(page);
    onCleanup(() => size.disconnect());
  });
  const [sorted, setSorted] = createSignal<{ column: number; down: boolean }>();
  const press = (column: number) => {
    const now = sorted();
    hold();
    setSorted(now?.column !== column ? { column, down: false } : now.down ? undefined : { column, down: true });
  };

  const [finding, setFinding] = createSignal(0);
  const [query, setQuery] = createSignal<FindQuery>();
  const words = createMemo(() => { const q = query(); return q && matcher(q); });
  const found = createMemo(() => { const re = words(); return re ? body().filter((r) => r.some((c) => c.search(re) >= 0)) : body(); });
  const rows = createMemo(() => { const by = sorted(); return by ? sortRows(found(), by.column, by.down) : found(); });
  /** The table's own finder: the page's, on the rows that are left. */
  const finder = (): Finder => {
    const marks = pageFinder(page, "thead"), from = page.scrollTop;
    hold();
    createEffect(on([query, rows, max], ([q]) => q && marks.look(q)));
    return {
      ...marks,
      look: (q) => void setQuery(q),
      close() {
        // Back among all the others, the row one was at is still in view.
        const top = page.getBoundingClientRect().top + 40;
        const at = words() && [...page.querySelectorAll("tbody tr")].find((r) => r.getBoundingClientRect().bottom > top);
        marks.close();
        setQuery(undefined);
        page.scrollTop = from;
        const row = at?.getBoundingClientRect(), box = page.getBoundingClientRect();
        if (at?.isConnected && (row!.top < top || row!.bottom > box.bottom)) at.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      },
    };
  };
  const says = () => { const n = found().length; return words() && n ? `${n.toLocaleString()} ${n === 1 ? "row" : "rows"}` : undefined; };
  onMount(() => props.handle({ page, focus: () => page.focus({ preventScroll: true }), find: () => setFinding(finding() + 1) }));
  onCleanup(() => props.handle());

  return <>
    <div ref={page} class="file-table" data-swipe="" tabIndex={0} role="region" aria-label={`Table of ${props.name}`}>
      <Show when={data().rows.length} fallback={<p class="muted small">Nothing in it.</p>}>
        <table>
          <Show when={head()}>
            <thead><tr><For each={cells(data().rows[0])}>{(c, i) => {
              const by = () => (sorted()?.column === i() ? sorted() : undefined);
              return <th scope="col" classList={{ num: numbers()[i()] }} aria-sort={by() ? (by()!.down ? "descending" : "ascending") : "none"}>
                <button type="button" onClick={() => press(i())}><span>{c}</span><Icon name={by()?.down ? "arrowDown" : "arrowUp"} size={12} /></button>
              </th>;
            }}</For><Show when={all() > COLUMNS}><th scope="col">{rest(data().rows[0])}</th></Show></tr></thead>
          </Show>
          <tbody><For each={rows().slice(0, max())}>{(row) => <tr><For each={cells(row)}>{(c, i) => <td classList={{ num: numbers()[i()] }}>{c}</td>}</For><Show when={all() > COLUMNS}><td class="muted">{rest(row)}</td></Show></tr>}</For></tbody>
        </table>
      </Show>
      <Show when={rows().length > max()}>
        <button type="button" class="btn btn-sm file-table-more" onClick={() => setMax(max() * 5)}>Show more rows</button>
      </Show>
    </div>
    <Show when={finding()}>
      <FindBar tile={page.closest<HTMLElement>(".file-tile, .file-window")!} label="Find in table" finder={finder()} says={says()} asked={finding()} close={() => setFinding(0)} />
    </Show>
  </>;
}
