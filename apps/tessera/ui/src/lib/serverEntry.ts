// The entry of a server this device knows: changed, or dropped once it was paired with anew. Only the pairing screen and its
// form need this; what else happens to such a server is in ./savedServers.ts, which the page that connects needs.
import { currentServer, reloadConfig, retryNow } from "./app";
import { backend } from "./backend";
import { moveUnsent } from "./send";
import type { SavedServer } from "./transport";
import { retireSignIn } from "./workspace";

export async function saveServer(server: SavedServer) {
  const cfg = await reloadConfig();
  const servers = cfg.servers.map((s) => (s.id === server.id ? server : s));
  await backend.saveConfig({ ...cfg, servers });
  await reloadConfig();
  if (server.id === currentServer) await retryNow();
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
