// This device was signed out on another one: nothing of that server is on the screen any more, and nothing on the
// device. Only the person's own words that never arrived stay until they go on, to be copied.
import { For, Show, batch, createSignal, onMount } from "solid-js";
import { OUT, activeServer, setPhase, switchServer } from "../lib/app";
import { removeServer } from "../lib/savedServers";
import { editing } from "../lib/editing";
import { onlyHere, type Words } from "../lib/onlyHere";
import { state } from "../lib/store";
import { setAddServerOpen, setArchivedOpen, setBotEditor, setChannelEditor, setCheatsheetOpen, setDrawerOpen, setJobEditor, setPaletteOpen, setRewindDialog, setSettingsTab, setSetupOpen } from "../lib/ui";
import { copyText, lsGet, lsSet } from "../lib/util";
import { draftsOf, getDraft, privateReloadDrafts } from "../lib/workspace";
import { Logo } from "./icons";
import "../styles/only-here.css";

const halfWritten = (): Words[] => draftsOf().filter((key) => !privateReloadDrafts().some((d) => d.identity === key)).flatMap((key) => [getDraft("", key), editing(key)?.before ?? ""].map((text) => ({
  kind: "message" as const,
  where: state.sessions[JSON.parse(key)[2]]?.info.title || "New chat",
  text,
}))).filter((w) => w.text.trim());

export default function SignedOut() {
  const [words, setWords] = createSignal(lsGet<Words[]>(OUT, []));
  const [copied, setCopied] = createSignal(false);
  const gone = state.conn.serverId;
  onMount(async () => {
    // What stood over the app isn't there when it comes back.
    batch(() => { setSettingsTab(null); setSetupOpen(false); setPaletteOpen(false); setDrawerOpen(false); setAddServerOpen(false); setArchivedOpen(false); setBotEditor(null); setChannelEditor(null); setJobEditor(null); setRewindDialog(null); setCheatsheetOpen(false); });
    const server = activeServer();
    if (!server || localStorage.getItem(OUT)) return;
    const mine = halfWritten();
    const list = [...await onlyHere(server.id).catch(() => []), ...mine].filter((w) => !w.hidden && w.text.trim()).map(({ kind, where, text }) => ({ kind, where, text }));
    lsSet(OUT, list);
    setWords(list);
    await removeServer(server.id);
  });
  const other = () => state.config?.servers.find((s) => s.id !== gone);
  const go = (server?: string) => {
    lsSet(OUT, undefined);
    setPhase(server ? "app" : "onboarding");
    if (server) void switchServer(server);
  };
  return (
    <div class="connect-screen">
      <div class="connect-card signed-out">
        <div class="connect-mark"><Logo size={56} /></div>
        <h1 class="serif">This device was signed out</h1>
        <Show when={words().length}>
          <section class="only-here" aria-label="Written here and never sent">
            <header>
              <span>Written here and never sent</span>
              <button type="button" class="btn btn-sm" onClick={async () => setCopied(await copyText(words().map((w) => `${w.where}\n${w.text}`).join("\n\n")))}>{copied() ? "Copied" : "Copy"}</button>
            </header>
            <ul>
              <For each={words()}>{(w) => <li><b>{w.where}</b><p>{w.text}</p></li>}</For>
            </ul>
          </section>
        </Show>
        <div class="connect-actions">
          <button type="button" class="btn btn-primary" onClick={() => go()}>Pair again</button>
          <Show when={other()}>{(s) => <button type="button" class="btn btn-ghost" onClick={() => go(s().id)}>Open {s().name}</button>}</Show>
        </div>
      </div>
    </div>
  );
}
