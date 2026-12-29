// Settings → Help & tour (at the foot of the list): the short tour, connecting
// an AI while there is none, the keyboard shortcuts, the one-time hints, the
// built-in guides, the terms, privacy and licences.
import { For, Show, createSignal } from "solid-js";
import { reconcile } from "solid-js/store";
import { HELP_PAGES } from "../../lib/helpPages";
import { prefs, setPrefs } from "../../lib/prefs";
import { noAi } from "../../lib/store";
import { openSetup, setCheatsheetOpen, setSettingsTab } from "../../lib/ui";
import { touchUi } from "../../lib/util";
import "../../styles/ux-start.css";
import { GuideLink, type GuideName } from "../Guide";
import { Icon } from "../icons";
import { startTour } from "../Tour";
import { Card, Row, Scope, Unfold } from "./kit";

const LEGAL: { name: GuideName; title: string }[] = [
  { name: "terms", title: "Terms of use" },
  { name: "privacy", title: "Privacy" },
  { name: "licences", title: "Open-source licences" },
];

export function HelpTab() {
  /** A hint is closed (`true`); the row stays while this page is open, so nothing moves under the finger. */
  const closed = () => Object.values({ ...prefs.hints, next: false }).some(Boolean);
  const [hints] = createSignal(closed());
  const later = (fn: () => void) => {
    setSettingsTab(null);
    setTimeout(fn, 300);
  };
  return (
    <div class="stack ux-start-help">
      <Card>
        <Row title="Take the tour" help="Five short steps: your chats, the message box, and where help is.">
          <button type="button" class="btn" onClick={() => later(startTour)}>
            <Icon name="play" size={16} /> Start the tour
          </button>
        </Row>
        <Show when={noAi()}>
          <Row id="setup-resume" title="Connect an AI" help="Nothing can answer you before one is connected.">
            <button type="button" class="btn" onClick={() => later(openSetup)}>
              Connect
            </button>
          </Row>
        </Show>
        <Show when={!touchUi()}>
          <Row id="keyboard-shortcuts" title="Keyboard shortcuts" help="Tiles, mosaics and chats from the keyboard. Alt / shows them anywhere.">
            <button type="button" class="btn" onClick={() => later(() => setCheatsheetOpen(true))}>
              <Icon name="keyboard" size={16} /> Show shortcuts
            </button>
          </Row>
        </Show>
        <Show when={hints()}>
          <Row title="Hints" help="Bring back the one-time hints you closed.">
            {/* A plain object would be merged into the store; reconcile replaces it. */}
            <button type="button" class="btn" disabled={!closed()} onClick={() => setPrefs("hints", reconcile({}))}>
              {closed() ? "Show hints again" : "They show again"}
            </button>
          </Row>
        </Show>
      </Card>
      <Scope label="Guides" />
      <Card>
        <ul class="help-guides">
          <For each={HELP_PAGES}>
            {(g) => (
              <li id={`help-${g.name}`} tabIndex={-1}>
                <GuideLink name={g.name}>{g.title}</GuideLink>
              </li>
            )}
          </For>
        </ul>
      </Card>
      <details class="start-legal">
        <summary class="disclosure" id="help-legal">Legal<Unfold /></summary>
        <p class="muted small help-legal-note">Tessera is free, open-source software (Apache License 2.0) and comes with no warranty. Its agents act for you, so what they do is your responsibility.</p>
        <ul class="help-guides help-legal">
          <For each={LEGAL}>
            {(g) => (
              <li>
                <GuideLink name={g.name}>{g.title}</GuideLink>
              </li>
            )}
          </For>
        </ul>
      </details>
    </div>
  );
}
