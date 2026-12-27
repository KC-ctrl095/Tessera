// The real src/lib/store.ts and history.ts against a server that lives here, with a clock of its own: chats at work, a line
// that takes its time, events that are dropped until `resync` comes, lines that break, tiles that open and close. Does the
// app show in the end what the server has? For tests/lost-news.test.mjs.
import { createRequire, registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// Solid as the browser has it, not its server build.
registerHooks({ resolve: (name, context, next) => next(name, /^solid-js/.test(name) ? { ...context, conditions: [...context.conditions, "browser"] } : context) });
const require = createRequire(import.meta.url), compiled = new Map();
const js = (name) => {
  if (!compiled.has(name)) compiled.set(name, ts.transpileModule(readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText);
  return compiled.get(name);
};
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const turn = () => new Promise((r) => setImmediate(r));

export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, below: (n) => Math.floor(next() * n), chance: (p) => next() < p, of: (l) => l[Math.floor(next() * l.length)] };
}

// ── the clock ────────────────────────────────────────────────────────────
export function clock() {
  let now = 1_800_000_000_000, n = 0;
  const timers = new Map(), frames = new Map();
  class Clock extends Date {
    constructor(...a) { a.length ? super(...a) : super(now); }
    static now() { return now; }
  }
  return {
    now: () => now, Clock, visible: true, timers,
    setTimeout: (f, ms = 0, ...rest) => { const id = ++n; timers.set(id, { at: now + Math.max(1, ms), f, rest, id }); return id; },
    clearTimeout: (id) => void timers.delete(id),
    raf: (f) => { const id = ++n; frames.set(id, f); return id; },
    caf: (id) => void frames.delete(id),
    step(ms) {
      now += ms;
      for (const t of [...timers.values()].filter((t) => t.at <= now).sort((a, b) => a.at - b.at || a.id - b.id)) if (timers.delete(t.id)) t.f(...t.rest);
      if (this.visible) for (const [id, f] of [...frames]) if (frames.delete(id)) f(now);
    },
  };
}

// ── the server ───────────────────────────────────────────────────────────
export function server(o = {}) {
  const chats = new Map();
  const conns = new Set();
  let stamp = 1_800_000_000_000, made = 0, calls = 0;
  const s = {
    chats, conns, page: o.page ?? 6, listPage: o.listPage ?? 4, tick: (ms) => (stamp += ms), log: [],
    emit(e) { for (const c of conns) c.event(clone(e)); },
    info(c) { return clone(c.info); },
    updated(c, at = true) { c.info.revision++; if (at) c.info.updated_at = ++stamp; c.info.last_seq = c.entries.at(-1)?.seq ?? 0; s.emit({ type: "session_updated", session: s.info(c) }); },
    make(more = {}) {
      const id = `c${++made}`;
      const c = { info: { id, title: id, kind: "chat", cwd: "/f", model: { provider: "p", model: "m" }, thinking: "auto", permission: "default", status: "idle", created_at: ++stamp, updated_at: stamp, last_seq: 0, members: [], usage: {}, context: {}, private: false, pinned: false, preview: "", steps: 0, fast: false, archived: false, revision: 1, ...more },
        entries: [], historyRevision: 0, streaming: null, approvals: [], queued: [], background: [] };
      chats.set(id, c);
      s.updated(c);
      return c;
    },
    add(c, body) {
      const e = { seq: (c.entries.at(-1)?.seq ?? 0) + 1, ts: ++stamp, ...body };
      c.entries.push(e);
      c.info.last_seq = e.seq;
      s.emit({ type: "entry_added", session_id: c.info.id, entry: e });
      return e;
    },
    say(c, text, more) { return s.add(c, { kind: "user", content: [{ type: "text", text }], ...more }); },
    begin(c) { c.streaming = { model: c.info.model, content: [], running_tools: [] }; s.emit({ type: "stream_started", session_id: c.info.id, model: c.info.model }); if (c.info.status !== "running") { c.info.status = "running"; s.updated(c); } },
    delta(c, text, index = 0, part = "text") {
      const p = (c.streaming.content[index] ??= { type: part, text: "" });
      p.text += text;
      s.emit({ type: "stream_delta", session_id: c.info.id, delta: { part, index, text } });
    },
    end(c, keep = true) {
      const { content } = c.streaming;
      c.streaming = null;
      s.emit({ type: "stream_ended", session_id: c.info.id });
      if (keep) s.add(c, { kind: "assistant", content, model: c.info.model });
    },
    idle(c) { c.info.status = "idle"; c.streaming = null; s.updated(c); },
    asks(c) {
      const request = { id: `a${++made}`, tool: "bash", args: {}, ts: ++stamp };
      c.approvals.push(request);
      c.info.status = "awaiting_approval";
      s.emit({ type: "approval_requested", session_id: c.info.id, request });
      s.updated(c);
    },
    answered(c) {
      const r = c.approvals.shift();
      s.emit({ type: "approval_resolved", session_id: c.info.id, request_id: r.id, decision: "allow" });
      c.info.status = "running";
      s.updated(c);
    },
    queue(c, list) { c.queued = list; s.emit({ type: "queue_changed", session_id: c.info.id, queued: list }); },
    rewind(c, to) {
      c.entries = c.entries.filter((e) => e.seq <= to);
      c.historyRevision++;
      s.updated(c);
      s.emit({ type: "session_rewound", session_id: c.info.id, to_seq: to });
    },
    rewrite(c, e, text) {
      const i = c.entries.indexOf(e);
      const now = { ...clone(e), content: [{ type: "text", text }] };
      c.entries[i] = now;
      c.historyRevision++;
      s.emit({ type: "entries_changed", session_id: c.info.id, entries: [now] });
    },
    remove(c) { chats.delete(c.info.id); s.emit({ type: "session_removed", session_id: c.info.id }); },
    answer({ method, params = {} }) {
      calls++;
      const need = () => chats.get(params.session_id) ?? (() => { throw Object.assign(new Error("no such chat"), { code: "not_found" }); })();
      const snap = (c, entries, before) => ({ info: s.info(c), entries: clone(entries), approvals: clone(c.approvals), queued: clone(c.queued), background: clone(c.background), streaming: clone(c.streaming), history_revision: c.historyRevision, history_before: before,
        children: [...chats.values()].filter((x) => x.info.parent_id === c.info.id && x.info.kind === "subagent").map((x) => s.info(x)) });
      switch (method) {
        case "hello": return { version: "x", session_list_pages: !o.old, light_events: true, commands: true, voice_engine: "auto", voice: true, voice_talk: true };
        case "get_session": { const c = need(); return snap(c, c.entries.filter((e) => e.seq > (params.since_seq ?? 0)), null); }
        case "get_session_page": {
          if (o.old) break;
          const c = need(), all = c.entries.filter((e) => e.seq < (params.before_seq ?? Infinity)), entries = all.slice(-s.page);
          return snap(c, entries, entries.length < all.length ? entries[0].seq : null);
        }
        case "list_sessions": return [...chats.values()].filter((c) => c.info.kind !== "subagent" && !c.info.archived === !params.archived).map((c) => ({ ...s.info(c), task: null }));
        case "list_session_page": {
          if (o.old) break;
          const all = [...chats.values()].filter((c) => c.info.kind !== "subagent" && !!c.info.archived === !!params.archived).sort((a, b) => b.info.updated_at - a.info.updated_at || (b.info.id < a.info.id ? -1 : 1));
          const b = params.before, from = b ? all.filter((c) => c.info.updated_at < b.updated_at || (c.info.updated_at === b.updated_at && c.info.id < b.id)) : all;
          const rows = from.slice(0, s.listPage), last = rows.at(-1);
          const more = rows.length < from.length ? { updated_at: last.info.updated_at, id: last.info.id } : null;
          if (!b) for (const c of chats.values()) if (!rows.includes(c) && (params.include_ids?.includes(c.info.id) || (!params.archived && c.info.kind !== "subagent" && !c.info.archived && c.info.status !== "idle"))) rows.push(c);
          return { sessions: rows.map((c) => s.info(c)), next_cursor: more };
        }
        case "list_bots": case "list_jobs": case "list_notes": case "list_providers": case "list_boards": case "list_machines": return [];
        case "setup_status": return {};
        case "follow_chats": case "negotiate_pictures": if (o.old || o.v030) break; return null;
        case "negotiate_events": if (o.old) break; return null;
      }
      throw Object.assign(new Error(`unknown variant \`${method}\``), { code: "bad_request" });
    },
    calls: () => calls,
  };
  return s;
}

/** One line to the server: first in, first out, with its latency. While `behind` events are dropped, then comes `resync`. */
export function line(srv, time, r, hear, o = {}) {
  const out = [], lag = o.lag ?? 20 + r.below(200);
  let followed = null, behind = false, dead = false;
  const later = [];
  const c = {
    behind: () => behind, lag, dropped: 0, sent: 0,
    event(e) {
      if (behind) return void c.dropped++;
      const id = e.session_id ?? e.session?.id;
      if (followed && id && !followed.has(id)) {
        if (e.type === "entry_added") e = { type: "entry_noted", session_id: id, seq: e.entry.seq, ...(e.entry.kind === "tool_result" ? { call_id: e.entry.call_id } : {}) };
        else if (e.type === "entries_changed" || e.type === "tool_output") return;
        else if (e.type === "stream_delta") e = { ...e, delta: { ...e.delta, text: "" } };
      }
      c.push({ event: e });
    },
    push(m) { c.sent++; out.push({ at: time.now() + lag / 2, m }); },
    lose() { behind = true; },
    caught() { if (!behind) return; behind = false; c.push({ event: { type: "resync" } }); },
    ask(req, resolve, reject) { later.push({ at: time.now() + lag / 2, req, resolve, reject }); },
    step() {
      if (dead) return;
      for (const q of later.splice(0)) {
        if (q.at > time.now()) { later.push(q); continue; }
        if (!q.done) {
          // Read in the order the questions came.
          const { method, params } = q.req;
          if (method === "follow_chats" && !o.old && !o.v030) followed = new Set(params.session_ids);
          else if (/^get_session(_page)?$/.test(method)) followed?.add(params.session_id);
          let m;
          try { m = { resolve: q.resolve, value: clone(srv.answer(q.req)) }; } catch (e) { m = { reject: q.reject, value: e }; }
          // Worked out now, on its way a little later: what happens in between may overtake it.
          q.done = m;
          q.at = time.now() + (o.hold?.(q.req) ?? (r.chance(0.3) ? r.below(o.slow ?? 60) : 0));
          if (q.at > time.now()) { later.push(q); continue; }
        }
        c.push(q.done);
      }
      while (out.length && out[0].at <= time.now()) {
        const { m } = out.shift();
        if (m.event) hear(m.event);
        else if (m.resolve) { m.resolve(m.value); }
        else m.reject(m.value);
      }
    },
    cut() { dead = true; srv.conns.delete(c); for (const q of [...later, ...out.map((x) => x.m)]) (q.reject ?? (() => {}))(Object.assign(new Error("Connection lost"), { code: "transport" })); },
    open: () => !dead,
    quiet: () => !out.length && !later.length && !behind,
  };
  srv.conns.add(c);
  return c;
}

// ── the app ──────────────────────────────────────────────────────────────
export function app(time) {
  let connection = 1, wire = null, conn = "connected";
  const pending = new Set(), removed = [];
  const call = (req) => new Promise((resolve, reject) => {
    if (!wire?.open()) return reject(Object.assign(new Error("Not connected"), { code: "not_sent" }));
    const p = { resolve: (v) => { pending.delete(p); resolve(v); }, reject: (e) => { pending.delete(p); reject(e); }, req };
    pending.add(p);
    wire.ask(req, p.resolve, p.reject);
  });
  const mods = {
    "solid-js": require("solid-js"), "solid-js/store": require("solid-js/store"),
    "./completion": { isCheckAck: () => false }, "./connectionGeneration": { connectionGeneration: () => connection },
    "./backend": { backend: { call, on() {}, onEvent() {}, onStatus() {} } },
    "./transport": { heardNow: () => time.now(), heardThen: (_a, tell) => tell() },
    "./machines": { machinesChanged() {} }, "./motion": { motionMs: () => 200 }, "./ui": { toast() {} },
    "./util": { reducedMotion: () => false, uid: () => "u" }, "./transcript": { TranscriptDeriver: class {}, turnText: () => "" },
  };
  const load = (name) => {
    const out = (mods[name] = {});
    vm.runInThisContext(`(function(exports, require, document, __APP_VERSION__, setTimeout, clearTimeout, Date, requestAnimationFrame, cancelAnimationFrame, console) { ${js(name.slice(2))} \n})`, { filename: name })(out,
      (id) => mods[id] ?? load(id), { get hidden() { return !time.visible; }, get visibilityState() { return time.visible ? "visible" : "hidden"; } }, "0", time.setTimeout, time.clearTimeout, time.Clock, time.raf, time.caf, { ...console, warn() {} });
    return out;
  };
  const store = load("./store");
  load("./history");
  const tiles = [null, null, null];
  store.setOpenSessionsProvider(() => tiles.filter(Boolean), () => tiles.filter(Boolean).slice(0, 1));
  store.onSessionRemoved((id) => { removed.push(id); tiles.forEach((t, i) => t === id && (tiles[i] = null)); });
  const tile = (i, id) => {
    tiles[i] = id;
    if (!id || !store.state.ready) return;
    const g = connection;
    store.ensureLoaded(id).catch((e) => { if (tiles[i] === id && g === connection && e.code === "not_found" && !store.state.sessions[id]) tiles[i] = null; });
  };
  const a = {
    store, tiles, tile, removed, pending, call, mods, load, hear: (e) => store.applyEvent(e), wire: () => wire, history: mods["./history"],
    connect(w) { wire = w; connection++; const was = store.state.ready; void store.bootstrap().then(() => {}, () => {}); a.was = was; },
    cut() { const w = wire; wire = null; connection++; for (const p of [...pending]) p.reject(Object.assign(new Error("Connection lost"), { code: "transport" })); w?.cut(); },
    ready() { if (store.state.ready && !a.told) { a.told = true; tiles.forEach((id, i) => id && tile(i, id)); } },
  };
  return a;
}

/** What is wrong with the chat as it stands here, in words. */
export function wrong(a, srv, id) {
  const c = srv.chats.get(id), s = a.store.state.sessions[id], out = [];
  if (!c) return s ? [`${id} is gone on the server and still here`] : [];
  if (!s) return [`${id} isn't here`];
  if (!s.loaded) return [`${id} isn't loaded`];
  const mine = s.entries.map((e) => `${e.seq}/${e.ts}/${JSON.stringify(e.content)}`), first = s.entries[0]?.seq ?? Infinity;
  const theirs = c.entries.filter((e) => e.seq >= first || !s.entries.length).map((e) => `${e.seq}/${e.ts}/${JSON.stringify(e.content)}`);
  if (mine.join() !== theirs.join()) out.push(`${id} messages: here ${s.entries.map((e) => e.seq).join(" ") || "none"}; there ${c.entries.map((e) => e.seq).join(" ") || "none"}${mine.length === theirs.length ? " (other words)" : ""}`);
  if (s.hasOlderHistory !== (c.entries.length > 0 && c.entries[0].seq < first)) out.push(`${id} older history: here ${s.hasOlderHistory}, first here ${first}, there ${c.entries[0]?.seq}`);
  const w = (x) => (x ? x.content.map((p) => p?.text).join("|") : null), live = s.streaming && !s.streaming.ended ? s.streaming : null;
  if (w(live) !== w(c.streaming) && !(c.streaming && !c.streaming.content.length && !live)) out.push(`${id} being written: here ${JSON.stringify(w(live))}, there ${JSON.stringify(w(c.streaming))}`);
  if (s.approvals.map((x) => x.id).join() !== c.approvals.map((x) => x.id).join()) out.push(`${id} questions: here ${s.approvals.map((x) => x.id)}, there ${c.approvals.map((x) => x.id)}`);
  if (JSON.stringify(s.queued) !== JSON.stringify(c.queued)) out.push(`${id} queue: here ${JSON.stringify(s.queued)}, there ${JSON.stringify(c.queued)}`);
  for (const k of ["status", "title", "archived", "last_seq", "revision"]) if (s.info[k] !== c.info[k]) out.push(`${id} ${k}: here ${s.info[k]}, there ${c.info[k]}`);
  if (s.rewind) out.push(`${id} is still fading from ${s.rewind.from}`);
  if (s.loading) out.push(`${id} still says that it loads`);
  if (s.loadingOlderHistory) out.push(`${id} still says that older messages load`);
  return out;
}
/** What is wrong with the list. */
export function wrongList(a, srv) {
  const out = [], { sessions } = a.store.state, open = new Set(a.tiles);
  for (const c of srv.chats.values()) {
    const s = sessions[c.info.id];
    if (c.info.kind === "subagent" || c.info.archived) continue;
    if (!s) { out.push(`list: ${c.info.id} is missing`); continue; }
    for (const k of ["status", "title", "archived"]) if (s.info[k] !== c.info[k]) out.push(`list: ${c.info.id} ${k}: here ${s.info[k]}, there ${c.info[k]}`);
  }
  for (const s of Object.values(sessions)) {
    const c = srv.chats.get(s.info.id);
    if (s.info.kind === "subagent") continue;
    if (!c) out.push(`list: ${s.info.id} is gone on the server`);
    else if (c.info.archived && !s.info.archived && !open.has(c.info.id)) out.push(`list: ${s.info.id} is in the archive`);
  }
  return out;
}
export { turn, clone };
