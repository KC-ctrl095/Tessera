// The server's security settings (`get_security` / `set_security`), one copy
// for Privacy & safety and its page "What commands can reach". Everything saves
// at once; choices that lower protection ask first (in the sections). Only the
// user changes these: agents have no request for them.
import { createSignal } from "solid-js";
import type { SecurityInfo } from "../../proto/SecurityInfo";
import { acceptChatFreedom } from "../../lib/freedom";
import { call, setState, state } from "../../lib/store";
import { RpcError } from "../../lib/transport";
import { toastError } from "../../lib/ui";

export type SecurityPatch = Partial<
  Pick<SecurityInfo, "sandbox" | "folders" | "ask_outside" | "redact_patterns" | "save_secrets_from_chat" | "secret_saving" | "secret_machines" | "secret_machines_picked" | "bot_handoff">
>;

const [info, setInfo] = createSignal<SecurityInfo | null>(null);
const [error, setError] = createSignal<unknown>(null);
/** What is being saved right now ("sandbox", "folders", a switch's key). */
const [busy, setBusy] = createSignal<string | null>(null);
export { busy as securityBusy, error as securityError, info as security };

/** A message on its way shows what the server will take out of it (chat/Unread.tsx). */
export function acceptTyped(next: SecurityInfo): SecurityInfo {
  if (state.server?.takes_typed) setState("server", "takes_typed", next.save_secrets_from_chat ? next.secret_saving ?? "auto" : "off");
  return next;
}

function acceptSecurity(next: SecurityInfo) {
  acceptChatFreedom(next);
  setInfo(acceptTyped(next));
}

/** Read them again (each time a section shows them: another device may have changed them). */
export async function loadSecurity() {
  try {
    acceptSecurity(await call<SecurityInfo>({ method: "get_security" }));
    setError(null);
  } catch (e) {
    setError(e);
  }
}

export async function saveSecurity(what: string, patch: SecurityPatch): Promise<boolean> {
  if (busy()) return false;
  setBusy(what);
  try {
    acceptSecurity(await call<SecurityInfo>({ method: "set_security", params: patch }));
    return true;
  } catch (e) {
    toastError(e, "Couldn't save");
    return false;
  } finally {
    setBusy(null);
  }
}

/** Passwords and keys stay out of chats and of what commands return: one switch for both (Passwords & keys). */
export const passwordsKeptOut = (i: SecurityInfo) => i.save_secrets_from_chat && i.redact_patterns;

/** A server from before these settings. */
export const oldSecurityServer = () => {
  const e = error();
  return e instanceof RpcError && (e.code === "bad_request" || e.code === "not_found") && /unknown|variant|method/i.test(e.message);
};
