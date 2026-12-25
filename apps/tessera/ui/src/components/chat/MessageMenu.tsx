// What can be done with a message beyond copying it: its menu, the numbers of an answer, an answer as it is read.
// Loads once the app has settled (App.tsx), or with the first press.
import { For, createMemo, createSignal } from "solid-js";
import { forkAndOpen } from "../../lib/actions";
import { asRead } from "../../lib/asRead";
import { turnStart } from "../../lib/history";
import { onDemand } from "../../lib/onDemand";
import { canRewind } from "../../lib/rewind";
import type { Mark } from "../../lib/marks";
import { api, modelLabel, type AssistantEntry, type SessionState } from "../../lib/store";
import { openSettings, toast, toastError } from "../../lib/ui";
import { copyText, fmtCost } from "../../lib/util";
import { when } from "../../lib/when";
import { openMenu, type Anchor, type MenuItem } from "../primitives";
import "../../styles/message-menu.css";
export { openFileMenu } from "../files/fileMenu";

/** An answer as it is read, and as a document where that is taken: headings, lists and tables stay what they are. */
export async function copyAnswer(markdown: string): Promise<boolean> {
  const draw = /^ *(```|~~~) *(card|chart|diagram|calc|status) *$/m.test(markdown) ? (await import("./AnswerVisual")).drawVisual : undefined;
  const { text, html } = asRead(markdown, draw);
  const flavours = { "text/plain": text, "text/html": html };
  try {
    await navigator.clipboard.write([new ClipboardItem(Object.fromEntries(Object.entries(flavours).map(([type, s]) => [type, new Blob([s], { type })])))]);
    return true;
  } catch {
    // Not every web view has that. A copy like the keyboard's takes both too, where text alone doesn't go either.
    const both = (e: ClipboardEvent) => {
      for (const [type, s] of Object.entries(flavours)) e.clipboardData!.setData(type, s);
      e.preventDefault();
    };
    document.addEventListener("copy", both);
    const ok = await copyText(text);
    document.removeEventListener("copy", both);
    return ok;
  }
}

/** Beside what was pressed, inside its tile; on phones too (no sheet for two rows). */
const beside = (at: Anchor) => ({ sheet: false, within: at instanceof HTMLElement ? at.closest(".pane") : undefined });
const copied = (text: string) => void copyText(text).then((ok) => ok && toast({ level: "success", message: "Copied", timeout: 1400 }));
const branch = (id: string, seq: number): MenuItem => ({ label: "Branch from here", icon: "fork", description: "A new chat with everything up to here", onSelect: () => void forkAndOpen(id, seq) });

export function answerMenu(at: HTMLElement, session: SessionState, seq: number, markdown?: () => Promise<string>) {
  openMenu(at, [
    { label: "Copy as Markdown", icon: "copy", disabled: !markdown, onSelect: () => void markdown!().then((text) => text && copied(text)) },
    ...(session.info.private ? [] : [branch(session.info.id, seq)]),
  ], "bottom-start", beside(at));
}

/** What takes a message back is loaded with the first menu that offers it, not with every chat. */
const editPart = onDemand(() => import("../../lib/rewindAction"));

/** `first`: what a long press offers before the rest (it has no buttons beside it). */
export function messageMenu(at: Anchor, session: SessionState | undefined, seq: number | undefined, paneId: string | null, first: MenuItem[] = []) {
  const info = session?.info, edits = !!info && seq !== undefined && canRewind(info);
  if (edits) void editPart.load();
  const items: MenuItem[] = [
    ...first,
    ...(edits ? [{
      label: "Edit", icon: "pencil" as const, description: "Nothing changes before you send it",
      onSelect: () => void editPart.load().then((m) => {
        if (m) void m.editMessage({ sessionId: info.id, seq, paneId });
        else toast({ level: "error", message: "Couldn't load this. Try again." });
      }),
    }] : []),
    ...(info && !info.private && seq !== undefined && seq > 1 ? [branch(info.id, seq - 1)] : []),
  ];
  if (items.length) openMenu(at, items, "bottom-end", beside(at));
}

/** A password that was taken out of a message. One that stays with this chat can still be saved for the others (a code is good for minutes). */
export function secretMenu(at: HTMLElement, mark: Mark, session?: SessionState) {
  const id = session?.info.id;
  openMenu(at, [
    ...(id && mark.how === "kept" && mark.name && !mark.name.startsWith("ONE_TIME_CODE") ? [{
      label: "Save for other chats", icon: "lock" as const, description: "In Passwords & keys, on this server",
      onSelect: () => void api.decideChatSecret(id, mark.name!, "save").catch((e) => toastError(e, "Could not save it")),
    }] : []),
    { label: "Passwords & keys", icon: "key", description: `The agent has only the name $${mark.var}`, onSelect: () => openSettings("secrets") },
  ], "bottom-start", beside(at));
}

export function openFacts(at: HTMLElement, session: SessionState, entry: AssistantEntry, first: number) {
  openMenu(at, [], "bottom-start", { ...beside(at), class: "answer-facts", content: () => <Facts session={session} entry={entry} first={first} /> });
}

/** Every request of the turn counts, not only the one that ended it: those before the loaded page as well. */
function Facts(props: { session: SessionState; entry: AssistantEntry; first: number }) {
  const [first, setFirst] = createSignal(props.first);
  if (props.session.hasOlderHistory) void turnStart(props.session.info.id, props.entry.seq).then((n) => n !== undefined && setFirst(n), () => {});
  const rows = createMemo(() => {
    const requests = props.session.entries.filter((e): e is AssistantEntry => e.kind === "assistant" && e.seq >= first() && e.seq <= props.entry.seq);
    const sum = (of: (u: AssistantEntry["usage"]) => number | undefined) => requests.reduce((n, e) => n + (of(e.usage) ?? 0), 0);
    const cost = fmtCost(sum((u) => u.cost_usd));
    return [
      ["Model", [...new Set(requests.map((e) => modelLabel(e.model)))].join(", ")],
      ["Finished", when(props.entry.ts, true)],
      ["Tokens in", sum((u) => u.input).toLocaleString()],
      ["From the cache", sum((u) => u.cache_read).toLocaleString()],
      ["Tokens out", sum((u) => u.output).toLocaleString()],
      ...(cost ? [["Cost", cost]] : []),
    ];
  });
  return <dl><For each={rows()}>{([name, value]) => <><dt>{name}</dt><dd>{value}</dd></>}</For></dl>;
}
