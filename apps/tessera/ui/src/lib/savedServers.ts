// The servers this device knows: changed, paired with again, and left with all that was kept here for them. No
// ordinary start needs this.
import { resetAlerts } from "./alerts";
import { activeServer, currentServer, noServer, phase, reloadConfig, retryNow, setPhase, switchServer } from "./app";
import { backend } from "./backend";
import { resetInbox } from "./inboxState";
import { moveUnsent } from "./send";
import { resetServerState, setState } from "./store";
import type { SavedServer } from "./transport";
import { setAddServerOpen } from "./ui";
import { forgetWorkspace, retireSignIn } from "./workspace";

export async function saveServer(server: SavedServer) {
  const cfg = await reloadConfig();
  const servers = cfg.servers.map((s) => (s.id === server.id ? server : s));
  await backend.saveConfig({ ...cfg, servers });
  await reloadConfig();
  if (server.id === currentServer) await retryNow();
}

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

/** Drop a saved server entry without touching the current connection (after re-pairing). */
export async function forgetServerEntry(id: string) {
  const cfg = await reloadConfig();
  if (!cfg.servers.some((s) => s.id === id)) return;
  if (id === currentServer) retireSignIn();
  if (currentServer && id !== currentServer) moveUnsent(id, currentServer);
  await backend.saveConfig({ ...cfg, servers: cfg.servers.filter((s) => s.id !== id), active: cfg.active === id ? null : cfg.active });
  await reloadConfig();
}
