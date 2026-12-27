// Settings → Appearance (this device): the theme, the text size, the accent
// colour, the spacing and the suggestions on new chats; under More what only
// matters where tiles stand side by side, and where files from chats open.
import { For, Show, type JSX } from "solid-js";
import { MATERIALS, materialOf, prefs, setPrefs, type Density, type Prefs, type ThemePref } from "../../lib/prefs";
import { isDesktopApp } from "../../lib/native";
import { isTauri, isTauriMobile, touchUi } from "../../lib/util";
import { workspace } from "../../lib/workspace";
import { Icon, type IconName } from "../icons";
import { Segmented } from "../controls";
import { Advanced, Card, Row, Scope, SwitchRow } from "./kit";

/** Text sizes in px, the smallest and the largest that lib/prefs.ts keeps among them. */
const TEXT_SIZES = [["Small", 13], ["Normal", 14], ["Large", 16], ["Larger", 19], ["Largest", 22]] as const;
const GAPS = [["None", 0], ["Small", 3], ["Normal", 6], ["Wide", 12]] as const;
/** The step a value stands for; one from the sliders of older versions counts for the step next to it. */
const step = <T extends string>(steps: readonly (readonly [T, number])[], value: number) =>
  steps.reduce((best, s) => (Math.abs(s[1] - value) < Math.abs(best[1] - value) ? s : best));

/** Choices that are shown, not named: what is chosen stands beside the title. */
function Pick(props: { id: string; title: string; value: string; children: JSX.Element }) {
  return (
    <div class="setting-row setting-pick" id={props.id} tabIndex={-1}>
      <div class="setting-text">
        <span class="setting-title">{props.title}</span>
        <span class="setting-help">{props.value}</span>
      </div>
      <div class="picks" role="radiogroup" aria-label={props.title}>
        {props.children}
      </div>
    </div>
  );
}

function ThemeCard(props: { value: ThemePref; label: string; icon: IconName; tip?: string }) {
  return (
    <button type="button" role="radio" class="theme-card" aria-label={props.tip} data-tip={props.tip} aria-checked={prefs.theme === props.value} classList={{ on: prefs.theme === props.value }} onClick={() => setPrefs("theme", props.value)}>
      <span class="theme-preview" data-preview={props.value}>
        <span class="tp-side" />
        <span class="tp-tile a" />
        <span class="tp-tile b" />
      </span>
      <span class="theme-label">
        <Icon name={props.icon} size={14} /> {props.label}
      </span>
    </button>
  );
}

/** Where files can open on this device: a tile always; a window on computers; this device's app in the apps. */
const openFilesChoices = (): { value: "tile" | "window" | "app"; label: string; icon: IconName }[] => [
  { value: "tile", label: "A tile", icon: "mosaic" },
  ...(isDesktopApp || (!isTauri && !touchUi()) ? [{ value: "window" as const, label: "A new window", icon: "appWindow" as IconName }] : []),
  ...(isTauri ? [{ value: "app" as const, label: isTauriMobile ? "An app on this phone" : "This computer's app", icon: "external" as IconName }] : []),
];

export function AppearanceTab() {
  const tiles = () => workspace.mode() !== "mobile";
  return (
    <div class="stack">
      <Scope label="This device" />
      <Card>
        <div class="theme-cards" id="look-theme" tabIndex={-1} data-setting-anchor role="radiogroup" aria-label="Theme">
          <ThemeCard value="dark" label="Dark" icon="moon" />
          <ThemeCard value="light" label="Light" icon="sun" />
          <ThemeCard value="system" label="Auto" tip="Match this device" icon="monitor" />
        </div>
      </Card>
      <Card>
        {/* First in its card, under parts of a fixed height: the size stays under the finger that changes it. */}
        <Pick id="look-text-size" title="Text size" value={step(TEXT_SIZES, prefs.fontSize)[0]}>
          <For each={TEXT_SIZES}>
            {([name, px]) => (
              <button type="button" role="radio" class="pick-size" aria-checked={step(TEXT_SIZES, prefs.fontSize)[0] === name} aria-label={name} data-tip={name}
                style={{ "font-size": `${px}px` }} onClick={() => setPrefs("fontSize", px)}>
                A
              </button>
            )}
          </For>
        </Pick>
        <Pick id="look-accent" title="Accent colour" value={materialOf(prefs.accent).name}>
          <For each={MATERIALS}>
            {(m) => (
              <button
                type="button"
                role="radio"
                class="accent-swatch"
                aria-checked={prefs.accent === m.id}
                aria-label={m.name}
                data-tip={m.name}
                style={{ "--m-dark": m.dark, "--m-light": m.light }}
                onClick={() => setPrefs("accent", m.id)}
              />
            )}
          </For>
        </Pick>
        <Row id="look-spacing" title="Spacing" help="Of lists and messages.">
          <Segmented<Density>
            label="Spacing"
            value={prefs.density}
            onChange={(v) => setPrefs("density", v)}
            options={[
              { value: "comfortable", label: "Roomy" },
              { value: "compact", label: "Compact" },
            ]}
          />
        </Row>
        <Row id="look-work" title="Work in chats" help="What is done between your message and the answer.">
          <Segmented<Prefs["work"]>
            label="Work in chats"
            value={prefs.work}
            onChange={(v) => setPrefs("work", v)}
            options={[
              { value: "hidden", label: "Hidden" },
              { value: "line", label: "One line" },
              { value: "open", label: "Open" },
            ]}
          />
        </Row>
        <SwitchRow id="help-suggestions" title="Suggestions on new chats" help="Three things to try, under the message box." checked={prefs.tips} onChange={(v) => setPrefs("tips", v)} />
      </Card>
      {/* A phone shows one tile and its browser opens files one way: nothing of this changes anything there. */}
      <Show when={tiles() || openFilesChoices().length > 1}>
        <Advanced label={tiles() ? "Tiles and files" : "Files"} openFor={["look-tile-gaps", "look-tile-dim", "look-tile-mouse", "look-files"]}>
          <Card>
            <Show when={tiles()}>
              <Row id="look-tile-gaps" title="Space between tiles">
                <Segmented
                  label="Space between tiles"
                  value={step(GAPS, prefs.gaps)[0]}
                  onChange={(v) => setPrefs("gaps", GAPS.find(([name]) => name === v)![1])}
                  options={GAPS.map(([name]) => ({ value: name, label: name }))}
                />
              </Row>
              <SwitchRow id="look-tile-dim" title="Dim other tiles" help="The tile you're in stands out." checked={prefs.dimInactive} onChange={(v) => setPrefs("dimInactive", v)} />
              <Show when={!touchUi()}>
                <SwitchRow id="look-tile-mouse" title="Focus follows the mouse" help="Off: click a tile first." checked={prefs.focusFollowsMouse} onChange={(v) => setPrefs("focusFollowsMouse", v)} />
              </Show>
            </Show>
            <Show when={openFilesChoices().length > 1}>
              <Row id="look-files" title="Where files open" help="Each file's ⋯ menu has the other ways.">
                <Segmented<"tile" | "window" | "app">
                  label="Where files open"
                  class="open-files-choice"
                  value={openFilesChoices().some((o) => o.value === prefs.openFiles) ? prefs.openFiles : "tile"}
                  onChange={(v) => setPrefs("openFiles", v)}
                  options={openFilesChoices()}
                />
              </Row>
            </Show>
          </Card>
        </Advanced>
      </Show>
    </div>
  );
}
