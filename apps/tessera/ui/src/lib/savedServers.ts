// The servers this device knows: paired with again, and left with all that was kept here for them. No ordinary start needs this.
import { resetAlerts } from "./alerts";
import { activeServer, currentServer, noServer, phase, reloadConfig, setPhase, switchServer } from "./app";
import { backend } from "./backend";
import { resetInbox } from "./inboxState";
import { moveUnsent } from "./send";
import { resetServerState, setState } from "./store";
import { setAddServerOpen } from "./ui";
import { forgetWorkspace, retireSignIn } from "./workspace";

/** Remove a saved server (or forget this browser's pairing in same-origin mode). `again`: only to pair with it anew. Nothing takes its place while a signed-out device says so. */
export async function removeServer(id: string, again = false) {
  const cfg = await reloadConfig();
  const servers = cfg.servers.filter((s) => s.id !== id);
  const active = cfg.active === id ? servers[0]?.id ?? null : cfg.active;
  if (id === currentServer) retireSignIn();
  await backend.saveConfig({ ...cfg, servers, active });
  if (!again) moveUnsent(id);
  if (id === currentServer) retireSignIn();
  await reloadConfig();
  if (id === currentServer) {
    if (active && phase() !== "out") await switchServer(active);
    else {
      backend.selectServer?.(null);
      await backend.disconnect().catch(() => {});
      resetInbox();
      resetAlerts();
      resetServerState();
      retireSignIn();
      noServer();
      setState("everConnected", false);
      if (phase() !== "out") setPhase("onboarding");
    }
  }
  if (!again) forgetWorkspace(id);
}

/** Pair this device with a server again (new code, new key); replaces the old entry on success. */
export async function pairAgain(id: string | undefined = activeServer()?.id) {
  if (!id) return;
  if (backend.sameOrigin) {
    await removeServer(id, true);
    return;
  }
  setAddServerOpen({ repair: id });
}
