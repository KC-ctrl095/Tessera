// What Passwords & keys holds now. A notice in a chat tells what was then: what stands there about a password (its mark, a
// line) goes by this, so a deleted one says that it is, and each has the name the list has.
import { createSignal, onCleanup } from "solid-js";
import type { SecretInfo } from "../proto/SecretInfo";
import { secretVars, type Mark } from "./marks";
import { api, onBootstrapped, onServerReset, state } from "./store";

const [held, setHeld] = createSignal<SecretInfo[]>([]);
/** It can't be read now: the notice's word has to do. */
const [failed, setFailed] = createSignal(false);
/** Reads that were begun, the newest that came in, and when the last one began. */
let begun = 0, had = 0, last = 0, due = false;
/** How many had begun when a password came up here: only a later one can tell that it is gone. */
const met = new Map<string, number>();

export async function readSecrets(): Promise<SecretInfo[]> {
  const nth = ++begun;
  last = Date.now();
  const all = await api.listSecrets();
  if (nth > had) {
    had = nth;
    setFailed(false);
    setHeld(all);
  }
  return all;
}

const ask = () => {
  if (due) return;
  due = true;
  queueMicrotask(() => { due = false; readSecrets().catch(() => setFailed(true)); });
};

/** Nothing was read since `it` came up. It will be. */
const unsure = (it: string) => {
  if (!met.has(it)) met.set(it, begun);
  if (begun <= met.get(it)!) ask();
  return had <= met.get(it)!;
};

/** What `$name` leads to. One that had another name before is still the same. */
const behind = (name: string, fits: (s: SecretInfo) => boolean) => {
  const all = held().filter(fits), is = (s: SecretInfo, as: string) => secretVars(as, s.kind, s.fields).includes(name);
  return all.find((s) => is(s, s.name)) ?? all.find((s) => s.was?.some((as) => is(s, as)));
};
const title = (s: SecretInfo) => s.description || s.name;

/** A mark as it is today. Its end waits while that isn't known. */
export function today(m: Mark): Mark {
  if (!m.var || !m.how) return m;
  // (One that another chat keeps for itself is not the one that was saved.)
  const s = behind(m.var, (s) => m.how !== "saved" || !s.chat);
  // (A code is called that, not what its login is.)
  if (s) return /_OTP$|^ONE_TIME_CODE/.test(m.var) ? m : { ...m, what: title(s), name: s.name };
  if (!unsure(`${m.var} ${m.how} ${m.at}`)) return { what: m.what, how: "gone" };
  return failed() || !state.ready ? m : { ...m, how: undefined, soon: m.how };
}

/** What a name stands for that this chat has no notice about: just sent, or written by its name. */
export function heldAs(name: string, chat: string): Mark | undefined {
  const s = behind(name, (s) => s.kind !== "custom" && (!s.chat || s.chat === chat));
  if (!s) return void (state.ready && unsure(`${chat} ${name}`));
  return s.kind === "login" && !name.endsWith("_PASSWORD") ? undefined : { what: title(s), how: s.chat ? "kept" : "saved", name: s.name, var: name };
}

/** How many on the screen go by it: for them it is read again when somebody comes back to this device. */
let shown = 0;
const look = (age: number) => { if (shown && state.ready && !document.hidden && Date.now() - last > age) ask(); };
export function keepUp() {
  shown++;
  look(10_000);
  onCleanup(() => shown--);
}
onBootstrapped(() => look(0));
window.addEventListener("focus", () => look(1000));
document.addEventListener("visibilitychange", () => look(1000));
onServerReset(() => {
  had = begun;
  last = 0;
  met.clear();
  setHeld([]);
});
