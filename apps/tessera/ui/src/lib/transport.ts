// Transport layer: how the UI reaches a Tessera server.
//
// * TauriTransport — inside the desktop/Android app the Rust side
//   (`tessera-client`) owns connections, endpoint fail-over, custom headers and
//   reconnects. We only `invoke` commands and `listen` to events
//   (see "Tauri bridge" in docs/PROTOCOL.md).
// * WsTransport — plain browsers (`tessera serve`): a direct WebSocket to
//   `/api/ws?token=…`, request/response correlation by id, auto-reconnect with
//   backoff, pairing via `POST /api/pair`, token in localStorage.
// * WebTransport — a browser at `/web/` ("Open Tessera in a web browser"):
//   the same, end-to-end encrypted like the apps (see e2e.ts), through
//   `/web/api/pair/*` and `/web/api/secure`.

import type { Request } from "../proto/Request";
import type { Event } from "../proto/Event";
import type { ErrorCode } from "../proto/ErrorCode";
import type { ServerMessage } from "../proto/ServerMessage";
import { lsGet, lsSet } from "./util";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "offline";

export interface ConnectionStatus {
  state: ConnectionState;
  serverId: string | null;
  /** Which endpoint is in use. */
  endpoint: string | null;
  error: string | null;
  /** Client-side extension (WsTransport only): when the next retry happens. */
  retryAt?: number | null;
  /** Tauri: the session is end-to-end encrypted (Noise) on top of the transport. */
  encrypted?: boolean;
  epoch?: number | null;
  /** The server itself said that it doesn't know this device any more. */
  signedOut?: boolean;
}

export interface SavedServer {
  id: string;
  name: string;
  /** Saved preference order; Rust races addresses and prefers the last successful login. */
  endpoints: string[];
  /** Proxy headers for remote HTTPS addresses, never plain HTTP or LAN hosts. */
  headers: Record<string, string>;
  /** Device token from pairing (never shown in the UI). */
  token: string;
  deviceName: string;
  /** Tauri: digest of the server key pinned at pairing, for display ("3f9a 1c2b …"). */
  fingerprint?: string;
  /** Tauri: always empty in the UI (kept on the Rust side); round-tripped as is. */
  serverKey?: string;
  /**
   * Tauri: how many times the server changed `endpoints`/`headers` (it says how devices reach it:
   * `get_server_route`). Round-tripped as is: a save carrying an older count doesn't undo that.
   */
  routeRev?: number;
}

export interface ClientConfig {
  servers: SavedServer[];
  active: string | null;
  /** Native saved-server snapshot revision. Preserve it on every save; a stale save is rejected, never silently retried. */
  revision?: number;
}

export interface PairParams {
  endpoints: string[];
  headers: Record<string, string>;
  code: string;
  deviceName: string;
  name: string;
}

export class RpcError extends Error {
  code: ErrorCode | "transport" | "not_sent";
  constructor(code: ErrorCode | "transport" | "not_sent", message: string, readonly reason?: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
  static from(e: unknown): RpcError {
    if (e instanceof RpcError) return e;
    if (e && typeof e === "object" && "code" in e && "message" in e) {
      const o = e as { code: RpcError["code"]; message: string; reason?: string };
      return new RpcError(o.code, String(o.message), o.reason);
    }
    if (typeof e === "string") return new RpcError("transport", e);
    if (e instanceof Error) return new RpcError("transport", e.message);
    return new RpcError("transport", "Unknown error");
  }
}

/** No answer is not a no. */
export const unanswered = (e: unknown) => {
  const { code, reason } = (e ?? {}) as { code?: string; reason?: string };
  return code === "not_sent" || code === "transport" || code === "busy" || reason === "connection";
};

export interface Transport {
  connect(): Promise<void>;
  /** Scoped requests don't wait for reconnect. Check ownership just before dispatch. */
  call<T>(req: Request, signal?: AbortSignal, beforeSend?: () => void): Promise<T>;
  onEvent(cb: (e: Event) => void): () => void;
  onStatus(cb: (s: ConnectionStatus) => void): () => void;
  /** How many bytes of what was sent have yet to leave this device (the app itself is asked with `native`). */
  unsent?(): number;
}

/** Saved-server management. Implemented by both transports. */
export interface ServerRegistry {
  readonly kind: "tauri" | "browser";
  /** Browser served by `tessera serve`: one implicit server (this origin); only a pairing code is needed. */
  readonly sameOrigin: boolean;
  getConfig(): Promise<ClientConfig>;
  selectServer?(id: string | null): void;
  saveConfig(config: ClientConfig): Promise<void>;
  /** Pair with a server; the result is saved and becomes the active server. */
  pair(p: PairParams): Promise<SavedServer>;
  /**
   * Make `id` the active server and connect to it. `keep`: a connection the
   * shell already has to it (after pairing, or starting a local server) stays.
   */
  switchTo(id: string, opts?: { keep?: boolean }): Promise<void>;
  disconnect(): Promise<void>;
  /**
   * The saved servers changed outside the page (Tauri: the shell updated a server's addresses and
   * proxy headers as its server said, e.g. after remote access was set up). Read them again.
   */
  onConfigChanged?(cb: () => void): () => void;
  /** Optional reachability check (browser only; Tauri probes on the Rust side). */
  probe?(endpoint: string, headers: Record<string, string>): Promise<ProbeResult>;
  /**
   * Pair from a scanned or pasted `tessera://pair?…` link (Tauri only). The link holds
   * the addresses, proxy headers, code and key fingerprint; the Rust side
   * refuses to save anything if the server's key doesn't match it.
   */
  pairLink?(link: string, deviceName: string): Promise<SavedServer>;
}

export interface ProbeResult {
  ok: boolean;
  version?: string;
  error?: string;
}



export type Backend = Transport & ServerRegistry;

class Emitter<T> {
  private subs = new Set<(v: T) => void>();
  on(cb: (v: T) => void): () => void {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
  emit(v: T) {
    for (const cb of [...this.subs]) {
      try {
        cb(v);
      } catch (err) {
        console.error(err);
      }
    }
  }
}

const joinUrl = (base: string, path: string) => base.replace(/\/+$/, "") + path;

// ─────────────────────────────────────────────────────────────── Tauri ────

/** The voices that are on (lib/voice/host.ts): they read aloud, listen or talk, whether anybody sees the page or not. */
export const voices = new Set<unknown>();

/** Tell what was heard at another moment: `heardNow` says that one meanwhile. */
export const heardThen = (at: number, tell: () => void) => {
  const now = heardAt;
  heardAt = at;
  try { tell(); } finally { heardAt = now; }
};

type TauriInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
/** What the shell told this page, and from where to ask on. */
interface News { page: number; after: number; news: [name: string, payload: unknown][] }

let heardAt = 0;
/** When the news being told now came: a phone's page hears what came while nobody looked in one piece, each with its moment. */
export const heardNow = () => heardAt || Date.now();

export class TauriTransport implements Backend {
  readonly kind = "tauri" as const;
  /** `asks` no: a file's own window, which is told nothing. */
  constructor(private asks = true) {}
  readonly sameOrigin = false;
  private events = new Emitter<Event>();
  private statuses = new Emitter<ConnectionStatus>();
  private configs = new Emitter<void>();
  private ready?: Promise<TauriInvoke>;
  private epoch?: number | null;
  private linkedServer: string | null = null;
  private selectedServer: string | null = null;

  selectServer(id: string | null) { this.selectedServer = id; }

  private init(): Promise<TauriInvoke> {
    this.ready ??= (async () => {
      const [core, ev] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]);
      const invoke = core.invoke as TauriInvoke;
      const hear = (name: string, payload: unknown) => {
        if (name === "event") this.events.emit(payload as Event);
        else if (name === "events") {
          for (const [at, e] of payload as [number, Event][]) { heardAt = at; this.events.emit(e); }
          heardAt = 0;
        } else if (name === "status") this.status(payload as ConnectionStatus);
        else this.configs.emit();
      };
      for (const name of ["event", "events", "status", "servers"]) await ev.listen("tessera://" + name, (e) => hear(name, e.payload));
      // Windows and Android tell it that way. The other shells hand it out in batches (src-tauri/src/page_events.rs says why).
      const news = this.asks ? await invoke<News | null>("page_events", { page: 0, after: 0, unseen: false }).catch(() => null) : null;
      if (news?.page) void this.read(invoke, news, hear);
      return invoke;
    })();
    return this.ready;
  }

  private async read(invoke: TauriInvoke, news: News, hear: (name: string, payload: unknown) => void) {
    // Whether anybody sees the page: hidden it says so, on another workspace it doesn't, but then its pictures stay away.
    // One that is heard doesn't wait.
    let drawn = performance.now(), waits = 0, unseen = false;
    const look = () => {
      const now = performance.now();
      if (!waits && (document.hidden || now - drawn > 1000)) {
        waits = now;
        requestAnimationFrame(() => {
          drawn = performance.now();
          waits = 0;
          if (unseen) invoke("page_seen").catch(() => {});
          unseen = false;
        });
      }
      return (unseen = !voices.size && (document.hidden || (waits > 0 && now - waits > 1000)));
    };
    for (let next: News | null = news; next; ) {
      const { page, after }: News = next;
      try {
        next = await invoke<News | null>("page_events", { page, after, unseen: look() });
        for (const [name, payload] of next?.news ?? []) hear(name.slice(10), payload);
      } catch {
        // An answer that was lost comes again: the shell keeps it until it is asked for the next one.
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  private status(s: ConnectionStatus) {
    const next = s.state === "connected" ? s.epoch : null;
    // A fast reconnect can supersede the previous connected status directly.
    if (this.epoch && next && this.epoch !== next) this.statuses.emit({ ...s, state: "disconnected", epoch: null });
    this.epoch = next;
    this.linkedServer = s.serverId;
    this.statuses.emit(s);
  }

  onConfigChanged(cb: () => void) {
    void this.init();
    return this.configs.on(cb);
  }

  private async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const invoke = await this.init();
    try {
      return await invoke<T>(cmd, args);
    } catch (e) {
      throw RpcError.from(e);
    }
  }

  async connect(): Promise<void> {
    const cfg = await this.getConfig();
    if (!cfg.active) {
      this.statuses.emit({ state: "disconnected", serverId: null, endpoint: null, error: null });
      return;
    }
    // The shell starts connecting before the WebView loads. Adopt that link
    // rather than cutting its first sync (or an already healthy link) short.
    await this.invoke("server_connect", { id: cfg.active, keep: true });
  }

  async call<T>(request: Request, signal?: AbortSignal, beforeSend?: () => void): Promise<T> {
    const serverId = this.selectedServer, epoch = this.epoch;
    const matches = () => serverId && serverId === this.selectedServer && serverId === this.linkedServer;
    if (!matches()) throw new RpcError("not_sent", "The server connection is changing");
    const invoke = await this.init();
    if (signal?.aborted) throw new DOMException("Request canceled", "AbortError");
    beforeSend?.();
    const scoped = signal || beforeSend;
    if (!matches() || (scoped && (!epoch || epoch !== this.epoch))) throw new RpcError("not_sent", "Connection changed");
    try { return await invoke<T>("rpc", { request, serverId, ...(scoped ? { epoch } : {}) }); }
    catch (e) { throw RpcError.from(e); }
  }

  onEvent(cb: (e: Event) => void) {
    void this.init();
    return this.events.on(cb);
  }

  onStatus(cb: (s: ConnectionStatus) => void) {
    void this.init();
    return this.statuses.on(cb);
  }

  getConfig(): Promise<ClientConfig> {
    return this.invoke<ClientConfig>("servers_get");
  }

  saveConfig(config: ClientConfig): Promise<void> {
    return this.invoke("servers_save", { config });
  }

  async pair(p: PairParams): Promise<SavedServer> {
    return this.invoke<SavedServer>("server_pair", {
      endpoints: p.endpoints,
      headers: p.headers,
      code: p.code,
      deviceName: p.deviceName,
      name: p.name,
    });
  }

  async pairLink(link: string, deviceName: string): Promise<SavedServer> {
    // `server_pair_link` saves the server, makes it active and connects.
    return this.invoke<SavedServer>("server_pair_link", { link, deviceName });
  }

  async switchTo(id: string, opts: { keep?: boolean } = {}): Promise<void> {
    // Kept, the shell reports the live connection's status itself.
    if (!opts.keep) this.statuses.emit({ state: "connecting", serverId: id, endpoint: null, error: null });
    await this.invoke("server_connect", { id, keep: !!opts.keep });
  }

  async disconnect(): Promise<void> {
    await this.invoke("server_disconnect");
  }
}

// ─────────────────────────────────────────────────────────── WebSocket ────

/** Somebody may be looking: then a lost connection is tried again every two seconds, otherwise gently. */
export const looked = () => document.visibilityState === "visible";

const LS_CONFIG = "tessera.clientConfig";
const LS_ORIGIN_TOKEN = "tessera.token";
const LS_ORIGIN_DEVICE = "tessera.deviceName";
export const ORIGIN_SERVER_ID = "origin";
/** The server's own words for a login it doesn't have. */
const SIGNED_OUT = "invalid or revoked token";

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: RpcError) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** What only asks. It may follow right behind the login: should the server not let us in, nothing was half done. */
const ASKS = /^(hello|follow_chats|(negotiate|list|get)_\w+)$/;

export class WsTransport implements Backend {
  readonly kind = "browser" as const;
  readonly sameOrigin: boolean;
  private events = new Emitter<Event>();
  private statuses = new Emitter<ConnectionStatus>();
  protected status: ConnectionStatus = { state: "disconnected", serverId: null, endpoint: null, error: null };
  protected ws: WebSocket | null = null;
  unsent = () => this.ws?.bufferedAmount ?? 0;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private openWaiters = new Set<{ server: string; done: (opened: boolean) => void }>();
  protected attempt = 0;
  protected generation = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private diagnosticAbort: AbortController | null = null;

  constructor(sameOrigin: boolean) {
    this.sameOrigin = sameOrigin;
    // Tried at once when the network comes back (an attempt from before can hang), the app is in front again, or
    // somebody types.
    window.addEventListener("online", () => this.status.state === "connected" || this.kick(true));
    document.addEventListener("visibilitychange", () => looked() && this.kick());
    document.addEventListener("keydown", () => this.kick(), true);
  }

  private kicked = 0;
  private kick(always = this.status.state === "offline" && Date.now() - this.kicked > 1000) {
    if (!always) return;
    this.kicked = Date.now();
    void this.connect();
  }

  protected setStatus(s: ConnectionStatus) {
    this.status = s;
    for (const w of this.openWaiters) {
      if (w.server !== s.serverId || s.state === "connected") {
        this.openWaiters.delete(w);
        w.done(w.server === s.serverId);
      }
    }
    this.statuses.emit(s);
  }

  onEvent(cb: (e: Event) => void) {
    return this.events.on(cb);
  }

  onStatus(cb: (s: ConnectionStatus) => void) {
    cb(this.status);
    return this.statuses.on(cb);
  }

  async getConfig(): Promise<ClientConfig> {
    if (this.sameOrigin) {
      const token = lsGet<string | null>(LS_ORIGIN_TOKEN, null);
      if (!token) return { servers: [], active: null };
      return {
        servers: [
          {
            id: ORIGIN_SERVER_ID,
            name: location.host || "This server",
            endpoints: [location.origin],
            headers: {},
            token,
            deviceName: lsGet(LS_ORIGIN_DEVICE, "Browser"),
          },
        ],
        active: ORIGIN_SERVER_ID,
      };
    }
    return lsGet<ClientConfig>(LS_CONFIG, { servers: [], active: null });
  }

  async saveConfig(config: ClientConfig): Promise<void> {
    if (this.sameOrigin) {
      const s = config.servers.find((x) => x.id === ORIGIN_SERVER_ID);
      lsSet(LS_ORIGIN_TOKEN, s?.token ?? undefined);
      if (s) lsSet(LS_ORIGIN_DEVICE, s.deviceName);
      return;
    }
    lsSet(LS_CONFIG, config);
  }

  async probe(endpoint: string, headers: Record<string, string>): Promise<ProbeResult> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3500);
    try {
      const res = await fetch(joinUrl(endpoint, "/api/health"), {
        headers: Object.keys(headers).length ? headers : undefined,
        signal: ctl.signal,
        cache: "no-store",
      });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const body = (await res.json()) as { name?: string; version?: string; protocol?: number };
      if (body.name !== "tessera") return { ok: false, error: "Not a Tessera server" };
      return { ok: true, version: body.version };
    } catch (e) {
      // fetch() only says "Failed to fetch" for DNS/refused/CORS/mixed-content.
      return { ok: false, error: ctl.signal.aborted ? "Timed out" : e instanceof TypeError ? "Unreachable" : e instanceof Error ? e.message : "Unreachable" };
    } finally {
      clearTimeout(t);
    }
  }

  async pair(p: PairParams): Promise<SavedServer> {
    return (await import("./pairHere")).pairPlain(this, p, own);
  }

  async switchTo(id: string): Promise<void> {
    const gen = ++this.generation;
    if (this.status.serverId !== id) {
      clearTimeout(this.retryTimer);
      this.closeSocket("Switching servers");
      this.setStatus({ state: "connecting", serverId: id, endpoint: null, error: null });
    }
    const cfg = await this.getConfig();
    if (gen !== this.generation) return;
    if (cfg.active !== id) await this.saveConfig({ ...cfg, active: id });
    if (gen === this.generation) await this.connect();
  }

  async disconnect(): Promise<void> {
    this.generation++;
    clearTimeout(this.retryTimer);
    this.closeSocket("Disconnected");
    this.setStatus({ state: "disconnected", serverId: null, endpoint: null, error: null });
  }

  /** (Re)connect to the active server now. Safe to call repeatedly (acts as "retry now"). */
  async connect(): Promise<void> {
    const gen = ++this.generation;
    clearTimeout(this.retryTimer);
    this.closeSocket("Reconnecting");
    const cfg = await this.getConfig();
    if (gen !== this.generation) return;
    const server = cfg.servers.find((s) => s.id === cfg.active);
    if (!server) {
      this.setStatus({ state: "disconnected", serverId: null, endpoint: null, error: null });
      return;
    }
    void this.loop(gen, server);
  }

  protected closeSocket(reason: string) {
    this.diagnosticAbort?.abort();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.onmessage = null;
      try {
        ws.close(1000, reason);
      } catch {
        /* ignore */
      }
    }
    this.failPending("Connection closed");
  }

  protected async loop(gen: number, server: SavedServer) {
    this.diagnosticAbort?.abort();
    this.setStatus({
      state: "connecting",
      serverId: server.id,
      endpoint: null,
      error: this.attempt > 0 ? this.status.error : null,
    });
    let lastError = "Unreachable";
    let diagnosticEndpoint: string | null = null;
    for (const ep of server.endpoints) {
      if (gen !== this.generation) return;
      if (!this.sameOrigin) {
        const p = await this.probe(ep, server.headers);
        if (gen !== this.generation) return;
        if (!p.ok) {
          lastError = `${ep}: ${p.error ?? "unreachable"}`;
          diagnosticEndpoint = null;
          continue;
        }
      }
      if (await this.openSocket(gen, server, ep)) return;
      if (gen !== this.generation) return;
      lastError = `${ep}: WebSocket failed (token revoked or proxy blocking upgrades?)`;
      diagnosticEndpoint = ep;
    }
    if (gen !== this.generation) return;
    // Retry scheduling is never held up by optional diagnostics, including
    // an HTTP reply whose JSON body never finishes.
    this.scheduleRetry(gen, server, lastError);
    const attempt = this.attempt;
    if (diagnosticEndpoint) void this.diagnoseWsFailure(diagnosticEndpoint, server.headers, server).then((error) => {
      if (error === SIGNED_OUT && gen === this.generation) return this.signedOut(server);
      if (error && gen === this.generation && attempt === this.attempt && this.status.state === "offline") {
        this.setStatus({ ...this.status, error });
      }
    });
  }

  protected async diagnoseWsFailure(ep: string, headers: Record<string, string>, server?: SavedServer): Promise<string | null> {
    this.diagnosticAbort?.abort();
    const ctl = new AbortController();
    this.diagnosticAbort = ctl;
    const timeout = setTimeout(() => ctl.abort(), 2000);
    const aborted = new Promise<null>((resolve) => ctl.signal.addEventListener("abort", () => resolve(null), { once: true }));
    try {
      return await Promise.race([this.explainWsFailure(ep, headers, ctl.signal, server).catch(() => null), aborted]);
    } finally {
      clearTimeout(timeout);
      if (this.diagnosticAbort === ctl) this.diagnosticAbort = null;
    }
  }

  protected openSocket(gen: number, server: SavedServer, ep: string): Promise<boolean> {
    return new Promise((resolve) => {
      const url = joinUrl(ep, "/api/ws").replace(/^http/i, "ws") + `?token=${encodeURIComponent(server.token)}`;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        resolve(false);
        return;
      }
      let opened = false;
      const timeout = setTimeout(() => {
        if (!opened) {
          ws.onclose = null;
          ws.close();
          resolve(false);
        }
      }, 8000);
      ws.onopen = () => {
        clearTimeout(timeout);
        if (gen !== this.generation) {
          ws.close();
          resolve(false);
          return;
        }
        opened = true;
        this.ws = ws;
        this.attempt = 0;
        this.setStatus({ state: "connected", serverId: server.id, endpoint: ep, error: null, retryAt: null });
        resolve(true);
      };
      ws.onmessage = (e) => this.onMessage(e.data);
      ws.onclose = (ev) => {
        clearTimeout(timeout);
        if (!opened) {
          resolve(false);
          return;
        }
        if (this.ws === ws) {
          this.ws = null;
          this.failPending("Connection lost");
          if (gen === this.generation) this.scheduleRetry(gen, server, ev.reason || "Connection lost", true);
        }
      };
    });
  }

  /** A failed upgrade has no readable body; ask over plain HTTP why (e.g. a 403 with an explanation). */
  protected async explainWsFailure(ep: string, headers: Record<string, string>, signal: AbortSignal, server?: SavedServer): Promise<string | null> {
    try {
      const res = await fetch(joinUrl(ep, "/api/ws") + (server ? `?token=${encodeURIComponent(server.token)}` : ""), { headers: Object.keys(headers).length ? headers : undefined, cache: "no-store", signal });
      if (res.status !== 401 && res.status !== 403) return null;
      const text = await res.text();
      if (text === SIGNED_OUT) return text;
      const body = JSON.parse(text) as { message?: string; error?: { message?: string } } | null;
      return body?.error?.message ?? body?.message ?? null;
    } catch {
      return null;
    }
  }

  /** No more tries: this device has to be paired again. */
  protected signedOut(server: SavedServer) {
    this.generation++;
    clearTimeout(this.retryTimer);
    this.setStatus({ state: "offline", serverId: server.id, endpoint: null, error: null, signedOut: true });
  }

  protected scheduleRetry(gen: number, server: SavedServer, error: string, immediate = false) {
    this.attempt++;
    const base = immediate && this.attempt === 1 ? 300 : Math.min(looked() ? 2000 : 15_000, 700 * 2 ** (this.attempt - 1));
    const delay = Math.round(base * (0.85 + Math.random() * 0.3));
    this.setStatus({ state: "offline", serverId: server.id, endpoint: null, error, retryAt: Date.now() + delay });
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (gen === this.generation) void this.loop(gen, server);
    }, delay);
  }

  protected failPending(message: string) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new RpcError("transport", message));
    }
    this.pending.clear();
  }

  protected onMessage(data: unknown) {
    if (typeof data !== "string") return;
    let msg: ServerMessage;
    try {
      msg = JSON.parse(data) as ServerMessage;
    } catch {
      return;
    }
    if ("event" in msg) {
      this.events.emit(msg.event);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if ("error" in msg) p.reject(RpcError.from(msg.error));
    else p.resolve(msg.result);
  }

  /** The open socket. Before the server has answered the login (`connecting` with an `epoch`) it is for what only asks. */
  private line({ method }: Request): WebSocket | null {
    const ws = this.status.state === "connected" || ASKS.test(method) ? this.ws : null;
    return ws?.readyState === WebSocket.OPEN ? ws : null;
  }

  private waitOpen(server: string, request: Request): Promise<WebSocket | null> {
    const ws = this.line(request);
    if (ws) return Promise.resolve(ws);
    return new Promise((resolve, reject) => {
      const waiter = { server, done: (opened: boolean) => {
        clearTimeout(timer);
        if (opened) resolve(this.ws);
        else reject(new RpcError("not_sent", "Connection changed"));
      } };
      const timer = setTimeout(() => {
        this.openWaiters.delete(waiter);
        reject(new RpcError("not_sent", "Not connected"));
      }, 20_000);
      this.openWaiters.add(waiter);
    });
  }

  async call<T>(request: Request, signal?: AbortSignal, beforeSend?: () => void): Promise<T> {
    const server = this.status.serverId;
    const ws = !signal && !beforeSend && server ? await this.waitOpen(server, request) : this.line(request);
    beforeSend?.();
    if (signal?.aborted || !ws || ws !== this.ws || server !== this.status.serverId || ws.readyState !== WebSocket.OPEN)
      throw new RpcError("not_sent", "Not connected");
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const fail = (message: string, notSent = false) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        reject(new RpcError(notSent ? "not_sent" : "transport", message));
      };
      const abort = () => fail("Request canceled");
      const timer = setTimeout(() => fail("Request timed out"), 120_000);
      const cleanup = () => signal?.removeEventListener("abort", abort);
      this.pending.set(id, { resolve: v => { cleanup(); resolve(v as T); }, reject: e => { cleanup(); reject(e); }, timer });
      signal?.addEventListener("abort", abort, { once: true });
      try { this.send(ws, JSON.stringify({ id, ...request })); }
      catch { fail("Not connected", true); }
    });
  }

  /** One message to the server on `ws`. */
  protected send(ws: WebSocket, text: string) {
    ws.send(text);
  }
}

// ──────────────────────────────────────────────── Web browser (`/web/`) ────

const LS_WEB = "tessera.web";
/** Where "Open Tessera in a web browser" serves the app and its API. */
const WEB = "/web";

/** What a browser keeps of its pairing (its key is in IndexedDB, unreadable; see e2e.ts). */
export interface WebPairing {
  token: string;
  deviceId: string;
  deviceName: string;
  /** The server's long-term key (base64), pinned at pairing. */
  serverKey: string;
  name: string;
}

/** Each socket's number (`ConnectionStatus.epoch`). */
let sockets = 0;
export type E2e = typeof import("./e2e");
let e2eModule: Promise<E2e> | undefined;
const e2e = () => (e2eModule ??= import("./e2e"));

const WEB_OFF = "Web browser access is turned off on this server.";
/** What `pairHere.ts` needs of this file: if it asked for it by an import, all this would become a file of its own. */
const own = { joinUrl, RpcError, ORIGIN_SERVER_ID, WEB, WEB_OFF };
export type Own = typeof own;

/**
 * A browser at `/web/` ("Open Tessera in a web browser"): pairs with a code
 * like the apps, keeps a key no script can read out, and talks to the
 * server end-to-end encrypted. Requests, reconnects and statuses work as in
 * {@link WsTransport}; only the socket underneath is sealed.
 */
export class WebTransport extends WsTransport {
  private channel: import("./e2e").Channel | null = null;
  /** Why the last connection attempt failed, when the server or the handshake said (shown while offline). */
  private failure: string | null = null;

  constructor() {
    super(true);
  }

  private saved(): WebPairing | null {
    return lsGet<WebPairing | null>(LS_WEB, null);
  }

  override async getConfig(): Promise<ClientConfig> {
    const w = this.saved();
    if (!w) return { servers: [], active: null };
    const fp = (await e2e()).fingerprint((await e2e()).unb64(w.serverKey));
    return {
      servers: [{ id: ORIGIN_SERVER_ID, name: w.name || location.host, endpoints: [location.origin], headers: {}, token: "", deviceName: w.deviceName, fingerprint: fp }],
      active: ORIGIN_SERVER_ID,
    };
  }

  /** Only forgetting is saved here: "Unpair this browser" signs it out on the server too and drops its key. */
  override async saveConfig(config: ClientConfig): Promise<void> {
    const w = this.saved();
    if (!w) return;
    const kept = config.servers.find((s) => s.id === ORIGIN_SERVER_ID);
    if (kept) {
      lsSet(LS_WEB, { ...w, deviceName: kept.deviceName || w.deviceName, name: kept.name || w.name });
      return;
    }
    if (this.ws) await this.call({ method: "revoke_device", params: { id: w.deviceId } } as Request).catch(() => undefined);
    lsSet(LS_WEB, undefined);
    await (await e2e()).dropDeviceKey();
  }

  override async probe(): Promise<ProbeResult> {
    return { ok: true };
  }

  override async pair(p: PairParams): Promise<SavedServer> {
    lsSet(LS_WEB, await (await import("./pairHere")).pairWeb(await e2e(), p, own));
    return (await this.getConfig()).servers[0];
  }

  protected override send(ws: WebSocket, text: string) {
    const ch = this.channel;
    if (!ch) throw new RpcError("transport", "Not connected");
    for (const f of ch.sealer.seal(new TextEncoder().encode(text))) ws.send(f);
  }

  protected override closeSocket(reason: string) {
    this.channel = null;
    super.closeSocket(reason);
  }

  protected override async explainWsFailure(_ep: string, _headers: Record<string, string>, signal: AbortSignal): Promise<string | null> {
    const failure = this.failure;
    this.failure = null;
    try {
      const res = await fetch(location.origin + WEB + "/api/health", { cache: "no-store", signal });
      if (res.status === 404) return WEB_OFF;
    } catch {
      /* offline */
    }
    return failure;
  }

  /** The handshake, then this browser's login with its proof; connected once the server says yes. */
  protected override async openSocket(gen: number, server: SavedServer, ep: string): Promise<boolean> {
    const w = this.saved();
    if (!w) return false;
    let lib: E2e, ws: WebSocket, hs: ReturnType<E2e["handshake"]>;
    try {
      lib = await e2e();
      hs = lib.handshake(lib.unb64(w.serverKey));
      // Its first message goes with the address: the answer comes with the open socket. (A key for this one connection, no secret.)
      ws = new WebSocket(ep.replace(/^http/i, "ws") + WEB + "/api/secure?first=" + encodeURIComponent(lib.b64(hs.message)));
    } catch {
      return false;
    }
    return new Promise((resolve) => {
      ws.binaryType = "arraybuffer";
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        if (!ok) {
          if (this.ws === ws) this.ws = this.channel = null, this.failPending("Connection lost");
          ws.onclose = null;
          ws.onmessage = null;
          try {
            ws.close();
          } catch {
            /* closed */
          }
        }
        resolve(ok);
      };
      const timeout = setTimeout(() => finish(false), 15_000);
      let step: "handshake" | "login" = "handshake";
      let channel: import("./e2e").Channel | null = null;
      const epoch = ++sockets;
      // Once more: a server from before that looks for it only here.
      ws.onopen = () => ws.send(hs.message);
      ws.onmessage = async (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return finish(false);
        const frame = new Uint8Array(ev.data);
        try {
          if (step === "handshake") {
            step = "login";
            channel = hs.finish(frame);
            const proof = await lib.prove(channel.handshakeHash), unpacks = lib.unpacks();
            for (const f of channel.sealer.seal(new TextEncoder().encode(JSON.stringify({ token: w.token, proof, unpacks })))) ws.send(f);
            channel.opener.unpacks = !!unpacks;
            if (done || gen !== this.generation) return finish(false);
            // It is the right server: what the page wants to know goes right behind the login, not a round trip after it.
            this.ws = ws;
            this.channel = channel;
            this.setStatus({ state: "connecting", serverId: server.id, endpoint: ep, error: null, retryAt: null, epoch });
            return;
          }
          if (!channel) return finish(false);
          const reply = channel.opener.open(frame);
          if (!reply) return;
          const answer = JSON.parse(new TextDecoder().decode(reply)) as { ok: boolean; error?: { message?: string } };
          if (!answer.ok) {
            // Switched off on the server meanwhile: still paired, tried again later.
            if (/turned off/i.test(answer.error?.message ?? "")) {
              this.failure = WEB_OFF;
              return finish(false);
            }
            // Signed out in Devices, or its pairing is gone on the server.
            this.signedOut(server);
            return finish(false);
          }
          if (gen !== this.generation) return finish(false);
          const ch = channel;
          this.attempt = 0;
          /** Unpacking takes a moment. What comes meanwhile waits: everything is heard in the order it was said. */
          let last: Promise<void> | null = null;
          ws.onmessage = (e) => {
            if (!(e.data instanceof ArrayBuffer)) return;
            // Tampered with or out of order: start again.
            const wrong = () => ws.close();
            try {
              const m = ch.opener.open(new Uint8Array(e.data));
              if (!m) return;
              const text = ch.opener.packed ? lib.unpack(m) : new TextDecoder().decode(m);
              if (typeof text === "string" && !last) return this.onMessage(text);
              const mine = Promise.all([text, last]).then(([said]) => {
                if (last === mine) last = null;
                if (this.ws === ws) this.onMessage(said);
              }).catch(wrong);
              last = mine;
            } catch {
              wrong();
            }
          };
          ws.onclose = (ev) => {
            if (this.ws === ws) {
              this.ws = null;
              this.channel = null;
              this.failPending("Connection lost");
              if (gen === this.generation) this.scheduleRetry(gen, server, ev.reason || "Connection lost", true);
            }
          };
          this.setStatus({ state: "connected", serverId: server.id, endpoint: ep, error: null, retryAt: null, encrypted: true, epoch });
          finish(true);
        } catch (err) {
          // The handshake failed (e.g. the server's key changed): said as it is.
          if (step === "login" && err instanceof Error) this.failure = err.message;
          finish(false);
        }
      };
      ws.onclose = (ev) => {
        // HANDSHAKE_FAILED in crates/server: it has another key than the one pinned here.
        if (ev.code === 4001) this.failure = "The server's key doesn't match the one saved when pairing. Pair again.";
        finish(false);
      };
    });
  }
}
