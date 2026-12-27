// Pairing a browser: what the pairing screen asks for once, so not part of what every start loads.
import type { PairRequest } from "../proto/PairRequest";
import type { PairResponse } from "../proto/PairResponse";
import type { E2e, Own, PairParams, SavedServer, WebPairing, WsTransport } from "./transport";
import { uid } from "./util";

/** With the server on this computer, or one reached over its plain address (development). */
export async function pairPlain(on: WsTransport, p: PairParams, { joinUrl, RpcError, ORIGIN_SERVER_ID }: Own): Promise<SavedServer> {
  const endpoints = on.sameOrigin ? [location.origin] : p.endpoints;
  let lastError = "No endpoints given";
  for (const ep of endpoints) {
    let res: Response;
    try {
      const body: PairRequest = { code: p.code.trim(), device_name: p.deviceName };
      res = await fetch(joinUrl(ep, "/api/pair"), {
        method: "POST",
        headers: { "content-type": "application/json", ...p.headers },
        body: JSON.stringify(body),
      });
    } catch (e) {
      lastError = `${ep}: ${e instanceof Error ? e.message : "unreachable"}`;
      continue;
    }
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const err = (await res.json()) as { message?: string; error?: { message?: string } | string };
        message = (typeof err.error === "object" ? err.error?.message : typeof err.error === "string" ? err.error : undefined) ?? err.message ?? message;
      } catch {
        /* not JSON */
      }
      if (res.status === 401 || res.status === 403 || res.status === 400 || res.status === 429) {
        throw new RpcError(res.status === 429 ? "busy" : "unauthorized", message);
      }
      lastError = `${ep}: ${message}`;
      continue;
    }
    const data = (await res.json()) as PairResponse;
    const saved: SavedServer = {
      id: on.sameOrigin ? ORIGIN_SERVER_ID : uid("srv_"),
      name: p.name.trim() || data.server.name || new URL(ep).host,
      endpoints,
      headers: p.headers,
      token: data.token,
      deviceName: p.deviceName,
    };
    const cfg = await on.getConfig();
    await on.saveConfig({ ...cfg, servers: [...cfg.servers.filter((s) => s.id !== saved.id), saved], active: saved.id });
    return saved;
  }
  throw new RpcError("transport", `Could not reach the server (${lastError})`);
}

async function postJson<T>({ RpcError, WEB, WEB_OFF }: Own, path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(location.origin + WEB + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  } catch {
    throw new RpcError("transport", "Couldn't reach the server. Check your connection and try again.");
  }
  if (res.ok) return (await res.json()) as T;
  if (res.status === 404) throw new RpcError("unauthorized", `${WEB_OFF} Turn it on in Settings → Connection on one of your devices.`);
  const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  const message = err?.error?.message ?? `HTTP ${res.status}`;
  throw new RpcError(res.status === 429 ? "busy" : res.status === 400 ? "bad_request" : "unauthorized", message);
}

/** At `/web/`: with a key of this browser's own that no script can read out. What it keeps of it. */
export async function pairWeb(lib: E2e, p: PairParams, own: Own): Promise<WebPairing> {
  const key = await lib.newDeviceKey();
  const pake = lib.pairStart(p.code);
  const started = await postJson<{ pairing: string; pake: string }>(own, "/api/pair/start", { pake: lib.b64(pake.message) });
  const keys = pake.finish(lib.unb64(started.pake));
  const hello = { device_name: p.deviceName, device_key: lib.b64(key.publicKey) };
  const finished = await postJson<{ sealed: string }>(own, "/api/pair/finish", {
    pairing: started.pairing,
    sealed: lib.b64(keys.sealToServer(new TextEncoder().encode(JSON.stringify(hello)))),
  });
  const grant = JSON.parse(new TextDecoder().decode(keys.openFromServer(lib.unb64(finished.sealed)))) as {
    token: string;
    device_id: string;
    server_key: string;
    server: { name: string };
  };
  await key.keep();
  return { token: grant.token, deviceId: grant.device_id, deviceName: p.deviceName, serverKey: grant.server_key, name: grant.server.name };
}
