// Who may connect: this computer only, or other devices on its network too.
import type { SetupStatus } from "../proto/SetupStatus";
import { localServerDetect, localServerRestart } from "./native";
import { api, state } from "./store";

/** This app reaches Tessera only because it runs on the same computer. */
export const onItsComputer = () => /^https?:\/\/(localhost|127\.|\[::1\])/i.test(state.conn.endpoint || location.origin);

/** The server runs on Windows (its sandbox description says so): Windows' firewall asks about it once it listens on the network. */
export const windowsServer = (st: SetupStatus | null | undefined) => /on Windows/.test(st?.sandbox ?? "");

/**
 * Let other devices in, or keep them out. The server does it at once; an older one has to start again, which the
 * desktop app does where that server is its own. Else the status still says `restart_needed`, and a person has to.
 */
export async function letIn(open: boolean, now: SetupStatus): Promise<SetupStatus> {
  const st = await api.setServerBind(`${open ? "0.0.0.0" : "127.0.0.1"}:${now.bind?.split(":").pop() || "7878"}`);
  if (!st.restart_needed || st.lan === open) return st;
  const here = await localServerDetect().catch(() => null);
  if (!here?.running || !here.saved || here.url !== state.conn.endpoint) return st;
  await localServerRestart();
  return api.setupStatus();
}
