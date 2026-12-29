// Pinned chats change places by dragging (lib/drag.ts), the same on every device. Loaded with the other drags.
import { batch } from "solid-js";
import { listOrder } from "./chatList";
import type { DropHint } from "./dragState";
import { call, setState, state } from "./store";
import { toastError } from "./ui";

/** Beside which pinned chat a drop would go. */
export type PinHint = Extract<DropHint, { pin: string }>;

/** The pinned chat under the pointer (`data-pin`), and on which side of it a drop goes. */
export function pinAt(x: number, y: number): PinHint | null {
  const row = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-pin]");
  if (!row) return null;
  const r = row.getBoundingClientRect();
  return { pin: row.dataset.pin!, after: y > r.top + r.height / 2 };
}

/** `ids` with `id` dropped before or after `at`. */
export function moved(ids: string[], id: string, at: string, after: boolean): string[] {
  const rest = ids.filter((x) => x !== id);
  const i = rest.indexOf(at);
  return i < 0 ? ids : [...rest.slice(0, i + Number(after)), id, ...rest.slice(i + Number(after))];
}

/** Put pinned chat `id` beside the other one. Refused by the server, it goes back. */
export async function dropPin(id: string, { pin, after }: PinHint) {
  if (pin === id) return;
  const was = Object.values(state.sessions).map((s) => s.info).filter((i) => i.pinned && !i.archived).sort(listOrder).map((i) => [i.id, i.pin_order] as const);
  const show = (places: (readonly [string, number | undefined])[]) =>
    batch(() => places.forEach(([id, place]) => state.sessions[id] && setState("sessions", id, "info", "pin_order", place)));
  const session_ids = moved(was.map(([id]) => id), id, pin, after);
  show(session_ids.map((id, i) => [id, i + 1]));
  try {
    await call<null>({ method: "order_pins", params: { session_ids } });
  } catch (e) {
    show(was);
    toastError(e);
  }
}
