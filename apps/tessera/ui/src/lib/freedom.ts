// How much freedom new chats get: one choice for all the user's devices, held
// by the server (`SecurityInfo.default_permission`). On a server from before
// that, or where nobody has chosen yet, each device keeps its own
// (`prefs.defaultPermission`), as before. A device whose own earlier choice
// differs from the shared one asks once which to keep.
import { createSignal } from "solid-js";
import type { PermissionMode } from "../proto/PermissionMode";
import type { SecurityInfo } from "../proto/SecurityInfo";
import { permissionInfo } from "./actions";
import { prefs, setPrefs } from "./prefs";
import { call, onBootstrapped } from "./store";
import { confirmDialog, toastError } from "./ui";

const [shared, setShared] = createSignal<PermissionMode | null>();
const [capped, setCapped] = createSignal(false);
export { shared as sharedChatFreedom };
export const serverPermission = (mode: PermissionMode) => capped() && (mode === "default" || mode === "auto") ? "ask" : mode;

export function acceptChatFreedom(info: SecurityInfo) {
  setCapped(info.sandbox === "auto" && info.sandbox_complete === false);
  setShared(info.default_permission ?? null);
}

/** How much freedom a new chat gets on this device now. */
export const newChatFreedom = (): PermissionMode => shared() ?? prefs.defaultPermission;

/** Change it for every device (this one keeps it too, for a server from before). */
export async function setNewChatFreedom(mode: PermissionMode): Promise<boolean> {
  try {
    const info = await call<SecurityInfo>({ method: "set_security", params: { default_permission: mode } });
    setPrefs("defaultPermission", mode);
    acceptChatFreedom(info);
    return true;
  } catch (e) {
    toastError(e, "Couldn't save the new chat preset");
    return false;
  }
}

/** Read the shared choice (on every connection: another device may have changed it). */
export async function loadNewChatFreedom() {
  let info: SecurityInfo;
  try {
    info = await call<SecurityInfo>({ method: "get_security" });
  } catch {
    return;
  }
  const theirs = info.default_permission ?? null;
  acceptChatFreedom(info);
  const mine = prefs.defaultPermission;
  // A ceiling isn't evidence that another device chose a different preset.
  if (capped() || !theirs || mine === theirs) return;
  // This device never chose: it follows the others without a question.
  if (mine === "default") return void setPrefs("defaultPermission", theirs);
  const [m, t] = [permissionInfo(mine).label, permissionInfo(theirs).label];
  const keepMine = await confirmDialog({
    title: "One choice for all your devices",
    body: `New chats on your other devices start with “${t}”; this device used “${m}”. It's one setting for all of them now (Settings → Privacy & safety).`,
    confirmLabel: `Use “${m}”`,
    cancelLabel: `Keep “${t}”`,
    danger: mine === "auto",
  });
  if (keepMine) await setNewChatFreedom(mine);
  else setPrefs("defaultPermission", theirs);
}

onBootstrapped((again) => again || void loadNewChatFreedom());
