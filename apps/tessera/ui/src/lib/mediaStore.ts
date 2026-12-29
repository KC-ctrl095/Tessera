// A shared file's bytes in this page, once for whoever needs them: the player, the
// picture, a tile, saving. Pieces come over the app's own connection, several at a
// time, and are kept as they come. A lost connection only makes them wait; what is
// already here is never asked for again. Given back when nobody looks at it.
import { createEffect, createRoot, on } from "solid-js";
import type { FileChunk } from "../proto/FileChunk";
import { call, onServerReset, onSessionRemoved, state } from "./store";
import { base64Blob } from "./util";

/** Small enough that a slow phone sees it move, big enough for a fast line. */
export const PIECE = 512 << 10;
/** For each piece of a message's picture (proto `PictureRef`) the server reads its message: as few as it allows. */
const pieceOf = (id: string) => (id.startsWith("sent:") ? 2 * PIECE : PIECE);
const IN_FLIGHT = 4;
/** A piece that takes longer: a slow line. What is on its way can't be taken back, and what is looked at next waits
 *  behind it: then they come one at a time, and one beside it for what somebody pressed. */
const LONG_MS = 1000;
/** (A smaller one that comes soon says nothing about the line.) */
const TELLS = 100 << 10;
/** What stays for a while after the last one looked away, and what stays longer. */
const KEEP_MS = 60_000;
const KEEP_MOST = 256 << 20;
const KEEP = 48 << 20;
/** The server answers but this piece fails: again after these, then it is an error. */
const AGAIN_MS = [400, 1500, 4000, 8000];

export interface Progress { have: number; size: number; /** No connection: it goes on by itself. */ waiting: boolean }
export interface Ask {
  /** 2: somebody pressed play or save. 1: it is only in view. */
  rank?: 1 | 2;
  /** Bigger than this: null instead of its bytes. */
  max: number;
  progress?: (p: Progress) => void;
  /** How far it is from what is looked at now: the nearest comes first. */
  off?: () => number;
  /** Throws when the answer isn't wanted any more. With it, a lost connection is an error, not a wait. */
  check?: () => void;
}
export interface Take { blob: Promise<Blob | null>; urge: () => void; stop: () => void }
type User = Ask & { rank: 1 | 2; since: number; done: (b: Blob | null) => void; fail: (e: unknown) => void };

interface Held {
  id: string;
  size: number;
  parts: (Blob | undefined)[];
  have: number;
  whole?: Blob;
  flying: Set<number>;
  users: Set<User>;
  tries: number;
  rest?: ReturnType<typeof setTimeout>;
  used: number;
}

const files = new Map<string, Held>();
let flying = 0;
let atOnce = 2;
/** When the last piece came: the next one had the line to itself since then. */
let came = 0;
let clock = 0;
let server: string | null = null;
const online = () => state.conn.state === "connected";

let following = false;
function follow() {
  if (following) return;
  following = true;
  // A chat's pictures go with it (a private one's are nowhere else), all of them when somebody signs out.
  onSessionRemoved((id) => drop(`sent:${id}:`));
  onServerReset(() => drop(""));
  createRoot(() => createEffect(on(() => [state.conn.state, state.conn.serverId] as const, ([, id]) => {
    // Another server's files have nothing to do with these.
    if (id && server && id !== server) {
      for (const h of files.values()) for (const u of [...h.users]) u.fail(new Error("Another server is open now."));
      files.clear();
    }
    if (id) server = id;
    for (const h of files.values()) {
      tell(h);
      if (!online()) for (const u of [...h.users]) if (u.check) u.fail(new Error("Not connected"));
    }
    pump();
  })));
}

/** Forget those whose id begins like this; whoever still waits for one hears that it doesn't come. */
function drop(of: string) {
  for (const h of [...files.values()]) if (h.id.startsWith(of)) {
    files.delete(h.id);
    for (const u of [...h.users]) u.fail(new Error("cancelled"));
  }
}

const tell = (h: Held) => {
  for (const u of h.users) u.progress?.({ have: h.have, size: h.size, waiting: !online() });
};
const pieces = (id: string, size: number) => Math.max(1, Math.ceil(size / pieceOf(id)));
const rank = (h: Held) => Math.max(0, ...[...h.users].map((u) => u.rank));
const since = (h: Held) => Math.min(...[...h.users].map((u) => u.since));
const off = (h: Held) => Math.min(...[...h.users].map((u) => u.off?.() ?? 0));

/** The next of its pieces to ask for (-1: none). */
const piece = (h: Held) => h.parts.findIndex((p, i) => !p && !h.flying.has(i));

/** The next piece somebody waits for: what was pressed first, then what is nearest, then the oldest wish. */
function next(): [Held, number] | undefined {
  const [first] = [...files.values()]
    .filter((h) => h.users.size && !h.whole && !h.rest && piece(h) >= 0)
    .map((h) => ({ h, rank: rank(h), off: off(h), since: since(h) }))
    .sort((a, b) => b.rank - a.rank || a.off - b.off || a.since - b.since);
  if (first && flying < Math.max(atOnce, first.rank)) return [first.h, piece(first.h)];
}

function pump() {
  while (flying < IN_FLIGHT && online()) {
    const n = next();
    if (!n) return;
    void fetchPiece(...n);
  }
}

async function fetchPiece(h: Held, i: number) {
  flying++;
  h.flying.add(i);
  const guard = [...h.users].find((u) => u.check), asked = performance.now();
  try {
    const len = pieceOf(h.id), offset = i * len;
    const c = await call<FileChunk>({ method: "read_shared_file", params: { id: h.id, offset, len } }, guard?.check);
    const now = performance.now(), took = now - Math.max(asked, came);
    came = now;
    if (took > LONG_MS) atOnce = 1;
    else if (c.data.length > TELLS) atOnce = IN_FLIGHT;
    if (c.size !== h.size) resize(h, c.size);
    if (h.parts[i] || h.whole) return;
    const blob = base64Blob(c.data, "application/octet-stream");
    if (blob.size !== Math.min(len, h.size - offset)) throw new Error("the file stopped arriving; try again");
    h.parts[i] = blob;
    h.have += blob.size;
    h.tries = 0;
    if (h.have === h.size) {
      h.whole = new Blob(h.parts as Blob[]);
      h.parts = [];
      tell(h);
      for (const u of [...h.users]) u.done(h.whole);
    } else tell(h);
  } catch (e) {
    if (guard && h.users.has(guard)) guard.fail(e);
    else if (online()) stumble(h, e);
  } finally {
    flying--;
    h.flying.delete(i);
    pump();
  }
}

/** The server says another size than the list did (or the list didn't know). */
function resize(h: Held, size: number) {
  h.size = size;
  h.parts = Array.from({ length: pieces(h.id, size) });
  h.have = 0;
  for (const u of [...h.users]) if (size > u.max) u.done(null);
}

/** A piece failed although there is a connection. */
function stumble(h: Held, e: unknown) {
  if (h.rest) return;
  const code = (e as { code?: string })?.code;
  const passing = !code || code === "transport" || code === "not_sent" || code === "busy" || code === "internal";
  const ms = passing ? AGAIN_MS[h.tries++] : undefined;
  if (ms === undefined) {
    h.tries = 0;
    for (const u of [...h.users]) u.fail(e);
  } else h.rest = setTimeout(() => { h.rest = undefined; pump(); }, ms);
}

/** Ask for a file's bytes; `stop` lets go of them (what is here stays for a while). */
export function take(f: { id: string; size?: number }, ask: Ask): Take {
  follow();
  let h = files.get(f.id);
  if (!h) files.set(f.id, (h = { id: f.id, size: f.size ?? 0, parts: Array.from({ length: pieces(f.id, f.size ?? 0) }), have: 0, flying: new Set(), users: new Set(), tries: 0, used: 0 }));
  const held = h;
  let user!: User;
  const blob = new Promise<Blob | null>((resolve, reject) => {
    const leave = () => { held.users.delete(user); held.used = Date.now(); tidy(); };
    user = { ...ask, rank: ask.rank ?? 1, since: ++clock, done: (b) => { leave(); resolve(b); }, fail: (e) => { leave(); reject(e); } };
  });
  if (held.size > ask.max) user.done(null);
  else if (held.whole) user.done(held.whole);
  else if (ask.check && !online()) user.fail(new Error("Not connected"));
  else {
    held.users.add(user);
    // (Of several that are asked for in one go the nearest is the first.)
    queueMicrotask(() => {
      if (held.users.has(user)) user.progress?.({ have: held.have, size: held.size, waiting: !online() });
      pump();
    });
  }
  return {
    blob,
    urge: () => { user.rank = 2; pump(); },
    stop: () => { if (held.users.has(user)) user.fail(new Error("cancelled")); },
  };
}

/** The whole file, when it is here already. */
export const wholeOf = (id: string) => files.get(id)?.whole;
/** Somebody shows these bytes now: they stay. Returns the letting go. */
export function hold(id: string): () => void {
  const h = files.get(id);
  if (!h) return () => {};
  const user = { rank: 1, since: ++clock, max: Infinity, done() {}, fail() {} } as User;
  h.users.add(user);
  return () => { h.users.delete(user); h.used = Date.now(); tidy(); };
}

let tidying: ReturnType<typeof setTimeout> | undefined;
/** Newest first: a little stays, much stays a minute (stopped, scrolled away and back), the rest goes. */
function tidy() {
  let total = 0, again = false;
  for (const h of [...files.values()].filter((h) => !h.users.size).sort((a, b) => b.used - a.used)) {
    total += h.have;
    if (total <= KEEP) continue;
    if (total > KEEP_MOST || Date.now() - h.used >= KEEP_MS) {
      clearTimeout(h.rest);
      files.delete(h.id);
      total -= h.have;
    } else again = true;
  }
  clearTimeout(tidying);
  if (again) tidying = setTimeout(tidy, KEEP_MS);
}
