// What only the beginning needs. It loads while nothing can answer here, or for a
// device just let in to a new Tessera (App.tsx, lib/enterApp.ts):
// · the screen that connects an AI opens by itself, once, unless somebody put it off here
// · under the first chat stands the button for it; after that one quiet line to what setting
//   up doesn't ask for (a look around, more devices, what keeps you safe). It goes with the
//   first message; Settings has all of it.
import { For, Show, createEffect, createRoot, createSignal } from "solid-js";
import { dismissHint, prefs } from "../../lib/prefs";
import { api, noAi, refreshProviders, state } from "../../lib/store";
import { openSettings, openSetup, setSetupOpen, setupOpen } from "../../lib/ui";
import { lsGet } from "../../lib/util";
import { startTour } from "../Tour";

const server = () => state.conn.serverId || "here";
const asked = new Map<string, Promise<unknown>>();
const [answered, setAnswered] = createSignal<string[]>([]);
/** What comes first here is known: the screen that connects an AI, or the chat. */
export const known = () => answered().includes(server());

/** Open the screen that connects an AI, once for each Tessera while the app is open. One that has an AI, or was set up before, needs none of it. */
export function offerAi(id = server()): Promise<unknown> {
  if (!asked.has(id))
    asked.set(
      id,
      api
        .setupStatus()
        .then(async (s) => {
          if (s.has_model) return;
          // (The chat's first line says whether something can answer.)
          if (s.completed || lsGet(`tessera.setup-paused.${id}`, false)) return state.providersLoaded || refreshProviders();
          if (id === server()) setSetupOpen(true);
          // (Until it is drawn. Not for ever: its file may not come.)
          for (let i = 0; i < 250 && setupOpen() && !document.querySelector(".setup-wizard"); i++) await new Promise((r) => setTimeout(r, 40));
        })
        .catch(() => null) // an older server doesn't know the question
        .then(() => setAnswered((all) => [...all, id])),
    );
  return asked.get(id)!;
}

createRoot(() => {
  createEffect(() => (noAi() || (state.server && !state.server.default_model)) && void offerAi());
  createEffect(() => prefs.hints.next === false && Object.keys(state.sessions).length && dismissHint("next"));
});

const WAYS: { label: string; go: () => void }[] = [
  { label: "Take the tour", go: startTour },
  { label: "Other devices", go: () => openSettings("devices") },
  { label: "Safety", go: () => openSettings("safety") },
];

export function FirstLine() {
  return (
    <Show
      when={noAi()}
      fallback={
        <Show when={prefs.hints.next === false}>
          <div class="hero-next" role="group" aria-label="Next">
            <For each={WAYS}>{(w) => <button type="button" class="link-btn" onClick={w.go}>{w.label}</button>}</For>
          </div>
        </Show>
      }
    >
      <div class="hero-next alone">
        <p>Nothing can answer here yet.</p>
        <button type="button" class="btn btn-primary btn-lg" onClick={openSetup}>Connect an AI</button>
      </div>
    </Show>
  );
}
