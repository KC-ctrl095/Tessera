// The way into the notification center (the bell): in the top bar on a computer and an unfolded
// phone, beside Settings in a folded phone's sidebar, once there is something in it (a newcomer's
// first screen stays simple). Its number is how many chats need the person, in their colour; when
// none does, how many entries are new. The center itself loads when first opened.
import { Show, lazy } from "solid-js";
import { dropAlerts } from "../lib/alerts";
import { inboxItems, inboxOpen, inboxUnread, setInboxOpen } from "../lib/inboxState";
import { refreshInbox } from "../lib/notificationInbox";
import { allNeeds } from "../lib/store";
import { Icon } from "./icons";

const NotificationInbox = lazy(() => import("./NotificationInbox"));

export function openInbox() {
  dropAlerts();
  setInboxOpen(true);
  void refreshInbox();
}

export function NotificationBell(props: { class?: string }) {
  const asks = () => allNeeds().length, count = () => asks() || inboxUnread();
  const label = (apart: string) => ["Notifications", asks() ? `${asks()} need${asks() === 1 ? "s" : ""} you` : inboxUnread() && `${inboxUnread()} unread`].filter(Boolean).join(apart);
  return (
    <Show when={asks() || inboxItems().length || inboxOpen()}>
      <button type="button" class={`notification-bell ${props.class ?? "tb-icon"}`} aria-label={label(", ")} aria-haspopup="dialog" aria-expanded={inboxOpen()} data-tip={label(" · ")} onClick={openInbox}>
        <Icon name="bell" size={17} />
        <Show when={count()}>
          {/* A quiet mark: up to 9, then 9+ (the label and tip carry the number). */}
          <span class="notification-badge" classList={{ asks: !!asks() }} aria-hidden="true">
            {count() > 9 ? "9+" : count()}
          </span>
        </Show>
      </button>
    </Show>
  );
}

/** Above the responsive headers, so folding or unfolding never closes it. */
export function NotificationOverlay() {
  return (
    <Show when={inboxOpen()}>
      <NotificationInbox />
    </Show>
  );
}
