import { createSignal } from "solid-js";
import { state } from "./store";
import { lsGet, lsSet } from "./util";

// Acknowledging one server's update says nothing about another's bots.
const key = () => `tessera.personalNoticeSeen.${state.conn.serverId ?? state.conn.endpoint}`;
const [seen, setSeen] = createSignal<string>();
export const personalNoticeSeen = () => seen() === key() || lsGet(key(), false);
export function dismissPersonalNotice() {
  lsSet(key(), true);
  setSeen(key());
}
