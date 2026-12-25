import { For, Show, createMemo, onMount, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { defaultOpen, openFile, type ViewFile } from "../../lib/fileOpen";
import { highlightInSteps } from "../../lib/markdown";
import { partWords, readParts, type ReadPart } from "../../lib/readText";
import { plainText, type SessionState } from "../../lib/store";
import { argsObject, detailsDiff, toolPresentation } from "../../lib/tools";
import { openFileMenu } from "../files/fileMenu";
import { CopyButton } from "../primitives";
import type { ToolView } from "./ToolCard";

interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk" | "meta";
  text: string;
  old?: number;
  new?: number;
}

export function parseDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  // Without a place in the file (lines of a change that was not made) they have no numbers.
  let o = NaN;
  let n = NaN;
  for (const raw of diff.replace(/\n$/, "").split("\n")) {
    if (raw.startsWith("@@")) {
      const m = raw.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        o = +m[1];
        n = +m[2];
      }
      out.push({ kind: "hunk", text: raw });
    } else if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("diff ") || raw.startsWith("index ")) {
      out.push({ kind: "meta", text: raw });
    } else if (raw.startsWith("+")) {
      out.push({ kind: "add", text: raw.slice(1), new: n++ });
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", text: raw.slice(1), old: o++ });
    } else if (raw.startsWith("\\")) {
      out.push({ kind: "meta", text: raw });
    } else {
      out.push({ kind: "ctx", text: raw.startsWith(" ") ? raw.slice(1) : raw, old: o++, new: n++ });
    }
  }
  return out;
}

export { diffStats } from "../../lib/tools";

/**
 * What a person reads of a patch: the lines, with their numbers. Its own marks are left out, but for a gap between two
 * places of a file and, in a patch of several files, the name of each.
 */
export function shownLines(diff: string): DiffLine[] {
  const lines = parseDiff(diff), many = lines.filter((l) => l.kind === "meta" && l.text.startsWith("+++ ")).length > 1;
  const out: DiffLine[] = [];
  let top = true;
  for (const [i, l] of lines.entries()) {
    if (l.kind === "meta") {
      if (many && l.text.startsWith("+++ ")) {
        // A file that is gone is named by what it was.
        const name = [l, lines[i - 1]].map((x) => x?.text.slice(4).split("\t")[0].replace(/^[ab]\//, "")).find((n) => n && n !== "/dev/null");
        out.push({ kind: "meta", text: name ?? "" });
        top = true;
      }
    } else if (l.kind !== "hunk") out.push(l), (top = false);
    else if (!top) out.push({ kind: "hunk", text: "⋯" });
  }
  return out;
}

/** Colored unified diff with old/new line numbers. */
function DiffView(props: { diff: string }) {
  const lines = createMemo(() => shownLines(props.diff));
  return (
    <div class="diff" role="table" aria-label="Diff">
      <For each={lines()}>
        {(l) => (
          <div class={`diff-line diff-${l.kind}`} role="row">
            <span class="diff-ln" aria-hidden="true">{l.old || ""}</span>
            <span class="diff-ln" aria-hidden="true">{l.new || ""}</span>
            <span class="diff-sign" aria-hidden="true">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : ""}</span>
            <span class="diff-text">{l.text || " "}</span>
          </div>
        )}
      </For>
    </div>
  );
}

/** Text to read, not code: its lines break at the edge and need no numbers (as in a file's tile, files/TextView.tsx). */
const PROSE = /\.(txt|md|markdown|rst|text)$/i;

/** What a `read` brought, file by file; `fallback` where that is no file's lines. */
export function ReadView(props: { text: string; args?: Record<string, unknown>; session?: SessionState; fallback: JSX.Element }) {
  const parts = createMemo(() => readParts(props.text, props.args));
  return (
    <Show when={parts()} fallback={props.fallback}>
      <For each={parts()}>{(p) => (typeof p === "string" ? <pre class="tool-pre">{p}</pre> : <ReadFile part={p} session={props.session} />)}</For>
    </Show>
  );
}

/** A file of the chat's folder or elsewhere on its server, as one to open: `path` is the whole path. */
function fileAt(path: string, session: SessionState | undefined, more?: Partial<ViewFile>): ViewFile {
  const info = session?.info;
  return { name: path.split(/[\\/]/).at(-1)!, path: /^([/~]|[a-z]:)/i.test(path) ? path : homeOf(session) + path, sessionId: info?.id, ...(info?.private ? { private: true } : {}), ...more };
}
const homeOf = (s?: SessionState) => (s?.info.cwd ? s.info.cwd.replace(/[\\/]*$/, "/") : "");
const partOf = (p: ReadPart): Partial<ViewFile> => ({ text: p.text, ...(p.part ? { from: p.first, of: p.of } : {}) });

/** The first line of the file that is new; none where all of it is. */
function firstNew(diff = ""): number | undefined {
  const lines = parseDiff(diff).filter((l) => l.kind !== "meta" && l.kind !== "hunk"), at = lines.findIndex((l) => l.kind !== "ctx");
  // (What was taken out has no line there any more: the one that follows.)
  return lines.some((l) => l.kind !== "add") ? lines.slice(at).find((l) => l.new)?.new : undefined;
}

/** The file a step read, wrote or changed: with its text where the chat has that, else only where it is. Null: it was more than one. */
export function stepFile(view: ToolView, session?: SessionState): ViewFile | null | undefined {
  const { kind, args } = toolPresentation(view.name, view.args), o = argsObject(args), { result } = view;
  if (!/^(read|write|edit)$/.test(kind)) return;
  const parts = kind === "read" && result && readParts(plainText(result.content), o)?.filter((p) => typeof p !== "string");
  if (parts && parts.length) return parts.length > 1 ? null : fileAt(parts[0].path, session, partOf(parts[0]));
  const said = result?.details as { path?: unknown; paths?: unknown[] } | undefined;
  const path = [said?.path, o?.path, o?.notebook_path].find((p): p is string => typeof p === "string" && !!p);
  if (!path || said?.paths?.[1]) return null;
  return fileAt(path, session, kind === "write" && view.status === "ok" && typeof o?.content === "string" ? { text: o.content, line: firstNew(detailsDiff(result?.details)) } : undefined);
}

/**
 * A file's name over its lines, from the chat's folder on as Tessera's own tools say it. It opens the file where this
 * person's files open, if the chat has its text; a right click says what else can be done.
 */
function FileName(props: { file: ViewFile; session?: SessionState }) {
  const home = homeOf(props.session), whole = props.file.path!, near = home && whole.startsWith(home) ? whole.slice(home.length) : whole;
  return (
    <Dynamic
      component={defaultOpen(props.file) ? "button" : "span"}
      class="read-name"
      title={whole}
      {...(defaultOpen(props.file) ? { type: "button", onClick: () => void openFile(props.file) } : {})}
      onContextMenu={(e: MouseEvent) => {
        e.preventDefault();
        openFileMenu({ x: e.clientX, y: e.clientY }, props.file);
      }}
    >
      <span class="read-dir">{near.slice(0, near.length - props.file.name.length)}</span>
      <span class="read-file">{props.file.name}</span>
    </Dynamic>
  );
}

/** What a step changed, or was to change (`wanted`), under the name of its file. */
export function Changes(props: { diff: string; view: ToolView; session?: SessionState; wanted?: boolean }) {
  const file = createMemo(() => stepFile(props.view, props.session)), said = props.wanted ? "Wanted change" : "Changes";
  return (
    <div class="tool-sec">
      <div class="tool-sec-head">
        <Show when={file()} fallback={<span>{said}</span>}>
          {(f) => <><FileName file={f()} session={props.session} /><Show when={props.wanted}><span class="read-range">{said}</span></Show></>}
        </Show>
        <CopyButton text={() => props.diff} label={`Copy ${said.toLowerCase()}`} size={13} class="sm" />
      </div>
      <DiffView diff={props.diff} />
    </div>
  );
}

/** One file that was read, under its name: its lines stand beside their numbers. */
function ReadFile({ part, session }: { part: ReadPart; session?: SessionState }) {
  const file = fileAt(part.path, session, partOf(part)), { name } = file;
  let code!: HTMLElement;
  onMount(() => highlightInSteps([code]));
  return (
    <div class="tool-sec">
      <div class="tool-sec-head">
        <FileName file={file} session={session} />
        <Show when={part.part}>
          <span class="read-range">{partWords(part.first, part.lines, part.of)}</span>
        </Show>
        <CopyButton text={() => part.text} label={`Copy ${name}`} size={13} class="sm" />
      </div>
      <Show when={part.lines} fallback={<p class="tool-note">The file is empty.</p>}>
        <div class="diff read" classList={{ prose: PROSE.test(name) }}>
          <Show when={!PROSE.test(name)}>
            <div class="read-nos" aria-hidden="true">
              {Array.from({ length: part.lines }, (_, i) => part.first + i).join("\n")}
            </div>
          </Show>
          <pre class="read-text">
            <code ref={code} class={`language-${name.split(".").pop()!.toLowerCase()}`}>{part.text}</code>
          </pre>
        </div>
      </Show>
      <Show when={part.note}>
        <p class="tool-note">{part.note}</p>
      </Show>
    </div>
  );
}
