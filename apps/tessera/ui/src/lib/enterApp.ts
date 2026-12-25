// From letting a device in to the first screen of Tessera, without another one in between:
// the pairing screen stays up, busy, until the next one stands over it or can be drawn whole.
import { beginning } from "../components/chat/ChatPane";
import { setPhase } from "./app";
import { tileParts } from "./dragState";
import { setPrefs } from "./prefs";
import { state } from "./store";
import { setupOpen } from "./ui";
import { ownRow } from "./util";
import { firstFreeWorkspace, getSyncState, startPage, switchWorkspace, workspace } from "./workspace";

/** Until it is so, but not for ever: the screen behind says what a connection is waiting for. */
async function until(so: () => unknown, ms: number) {
  const end = Date.now() + ms;
  while (!so() && Date.now() < end) await new Promise((r) => setTimeout(r, 40));
}

/** A computer just let in starts with one thing, a new chat; what the other devices have open stays in its tabs. */
function startAlone() {
  const i = firstFreeWorkspace();
  if (i < 0 || workspace.mode() === "mobile" || !workspace.order()[1]) return;
  startPage();
  switchWorkspace(i);
}

/** Wait for this device's first sync, then open the chat, or connecting an AI when there is none yet. */
export async function enterApp(): Promise<void> {
  // It has never shown this server's chats: the others' tiles are on their way (lib/mosaicSync.ts).
  const first = !ownRow() && !getSyncState();
  if (first) void tileParts.load();
  await until(() => state.ready, 10_000);
  if (state.ready) {
    if (first) {
      await until(getSyncState, 1000);
      startAlone();
    }
    // A new Tessera: its first chat says where the rest is (components/chat/Beginning.tsx).
    if (!Object.keys(state.sessions).length) setPrefs("hints", "next", false);
    await (await beginning.load())?.offerAi();
    if (setupOpen()) await until(() => document.querySelector(".setup-wizard"), 3000);
  }
  setPhase("app");
}
