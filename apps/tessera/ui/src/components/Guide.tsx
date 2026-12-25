// The help pages (docs/help) and the legal pages, served by `get_guide`, read in
// place: they work offline and need no public website.
import { createEffect, createResource, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { api } from "../lib/store";
import { inApp } from "../lib/helpPages";
import { errorMessage, openSettings, settingsTab, type SettingsTab } from "../lib/ui";
import { Markdown } from "./chat/Markdown";
import { Icon } from "./icons";
import { Modal, useBackToClose } from "./primitives";

export type GuideName = "how-do-i" | "security" | "remote-access" | "claude-code" | "notifications" | "machines" | "windows" | "windows-start" | "terms" | "privacy" | "licences";

/** A link that opens a guide in a reader. */
export function GuideLink(props: { name: GuideName; children: JSX.Element; class?: string }) {
  const [open, setOpen] = createSignal(false);
  return (
    <>
      <button type="button" class={props.class ?? "link-btn"} onClick={() => setOpen(true)}>
        {props.children} <Icon name="book" size={12} />
      </button>
      <Show when={open()}>
        <GuideReader name={props.name} onClose={() => setOpen(false)} />
      </Show>
    </>
  );
}

function GuideReader(props: { name: GuideName; onClose: () => void }) {
  // A link in a page to another one opens it here.
  const [name, setName] = createSignal(props.name);
  const [guide] = createResource(name, (name) => api.getGuide(name));
  // Read only once it's there: reading it while it loads would hand the wait to the nearest
  // Suspense (Settings' sections, which would blank out under the guide) and hold this dialog's
  // setup (its back-gesture entry) until then. The page before stays until the next one is in.
  const loaded = () => (guide.state === "ready" || guide.state === "refreshing" ? guide.latest : undefined);
  // Opened from Settings, a page's "Settings → …" takes you there.
  const settingsOpen = settingsTab() !== null;
  const text = (markdown: string) => inApp(markdown.replace(/^#[^\n]*\n+/, ""), settingsOpen);
  const failed = () =>
    /^no guide /.test(errorMessage(guide.error)) ? "This page comes with a newer Tessera. Update the Tessera you run to read it." : `The guide couldn't be loaded: ${errorMessage(guide.error)}`;
  let page: HTMLDivElement | undefined;
  // A page starts at its top, one gone back to where it was left.
  let at = 0;
  createEffect(() => { if (loaded()) requestAnimationFrame(() => { if (page) page.scrollTop = at; }); });
  // Back goes to the page a link was followed from, and only then closes the reader.
  const [before, setBefore] = createSignal<[GuideName, number][]>([]);
  createEffect(() => {
    const last = before().at(-1);
    if (!last) return;
    onCleanup(useBackToClose(() => { at = last[1]; setBefore((b) => b.slice(0, -1)); setName(last[0]); }));
  });
  const follow = (e: MouseEvent) => {
    const link = (e.target as HTMLElement).closest("a[href^='#page='], a[href^='#go=']");
    if (!link) return;
    e.preventDefault();
    const [kind, to] = link.getAttribute("href")!.slice(1).split("=");
    if (kind === "page") {
      const left = page?.scrollTop ?? 0;
      at = 0;
      setBefore((b) => [...b, [name(), left]]);
      return setName(to as GuideName);
    }
    props.onClose();
    openSettings(to as SettingsTab);
  };
  return (
    <Modal onClose={props.onClose} title={loaded()?.title ?? "Guide"} size="lg" class="guide-modal">
      <Show
        when={loaded()}
        fallback={
          <p class="guide-wait muted">{guide.error ? failed() : "Loading…"}</p>
        }
      >
        {(g) => (
          <div ref={page} class="guide-body" onClick={follow}>
            <Markdown text={text(g().markdown)} />
            <Show when={name() === "licences"}>
              <LicenceTexts />
            </Show>
          </div>
        )}
      </Show>
    </Modal>
  );
}

/**
 * The full licence texts this app carries (lib/licences.ts, in every build: the desktop and
 * Android apps too), shown on demand under the licences page: they're long.
 */
function LicenceTexts() {
  const [open, setOpen] = createSignal(false);
  const [texts] = createResource(open, () => import("../lib/licences").then((m) => m.LICENCE_TEXTS));
  return (
    <div class="licence-texts">
      <button type="button" class="disclosure" aria-expanded={open()} onClick={() => setOpen(!open())}>
        The full licence texts in this app
        <Icon name="chevronDown" size={14} class="unfold" />
      </button>
      <Show when={open() && texts.state === "ready" ? texts() : undefined}>
        {(list) => (
          <div class="licence-list">
            {list().map((t) => (
              <section>
                <h3>{t.title}</h3>
                <pre>{t.text}</pre>
              </section>
            ))}
          </div>
        )}
      </Show>
    </div>
  );
}
