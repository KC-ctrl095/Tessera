# Architecture

## Layers

| Layer | Crate / app | Depends on |
|---|---|---|
| 1. Core harness | `crates/core` | `proto` only |
| 2. Compatibility interfaces | `crates/cli` (TUI + one-shot), `crates/server` (HTTP/WS), `crates/proto` | core |
| 3. Rich clients | `apps/tessera` (Tauri: Linux, Windows, Android; web UI) | `client`, `proto` — never `core` |
| 4. Higher-level agent systems | subagents, scheduled jobs, learning loop (in core, all optional at runtime) | core |
| 5. Optional extensions | MCP servers, skills | configured, not compiled in |

The core never depends on a GUI. The apps never link the engine: they talk to
a server, so the Android app stays small and a phone never runs agent work.

## Processes

```
tessera serve            one engine per data directory, owns the SQLite DB
  ├─ HTTP  /api/health   probing (public)
  ├─ HTTP  /api/pair     pairing code → device token (rate limited)
  └─ WS    /api/ws       all requests + event stream (token auth)

tessera (TUI / run)      if a server runs on this data dir → connects to it as a
                         local device; else runs the engine in-process
Tauri app                Rust side owns the connection (headers, endpoint
                         selection, reconnect); web UI talks to it over IPC
```

## Engine (crates/core/src/engine.rs)

- **Sessions** are actors-by-convention: one `Rt` per loaded session holding
  info, internal state, the live streaming snapshot, queued steering and
  follow-up messages, and the cancel token of the running turn.
- **Turn loop**: drain steering → maybe compact → build request → stream
  (retries for transient/rate-limit errors, compact-and-retry on context
  overflow) → persist the assistant entry → run tools (concurrency-safe calls
  in parallel, others in order; approvals; guardrails) → persist results →
  repeat; follow-ups start after the model stops.
- **Persistence**: every entry is appended to SQLite before it is broadcast.
  Tool calls are marked started/finished in `tool_runs`, which is how crash
  recovery distinguishes *never ran* from *outcome unknown*.
- **Start** (`engine/settle.rs`, `store/unsettled.rs`): a start looks only at chats
  that were in the middle of something. `sessions.awake` says which: 1, or 0 for one
  at rest. It is NULL where an older version wrote last (a trigger sees to that). Those
  used last, and those that surely were at work, are then settled before the port
  opens, the others behind it in small steps, and any chat before its first reader
  gets it. Whatever a start does to a chat needs its condition in `settle::awake`:
  a debug build checks at every start that the chats at rest have nothing to do.
- **Events** are broadcast to every subscriber. An app may ask for the words of
  its open chats only (`follow_chats`). Deltas are not persisted, and
  `get_session { since_seq }` returns missed entries plus the in-progress
  stream so clients resynchronise exactly.

## Context engine (crates/core/src/context.rs)

What the model sees for a session:

```
[system prompt: frozen per session, made anew at compaction or as said below]
[checkpoint: prefix + task ledger (verbatim, as of the last history edit) + summary + user messages (verbatim) + files changed]   ← only after a compaction
[entries from first_kept_seq … now]
    tool results older than pruned_until → one-line stubs (recall seq=N)
    oversized results older than demote_before → head+tail (recall seq=N)
    thinking before the latest history edit (or thinking_before) → dropped
    notes on what is new since the system prompt (prompt_added) → where the chat first read them
```

When a chat is loaded again, or a setting or the profile changed, its system
prompt is made anew and compared with the one it has (`prompt::new_memory`).
With nothing new but memory entries or another branch in its folder it keeps
the old one, so the provider finds the whole chat in its cache, and reads the
news behind what was said so far. An entry changed or taken away, or any other
difference, brings the new prompt, and the notes go with the old one. A channel
always gets the new one: its bots don't all read the same memory. So does
Claude Code: of the conversation it keeps nothing can be taken back, so what
memory says stands in the instructions Tessera appends and nowhere else.

Every history edit (a trim, a checkpoint) and every system prompt that a
setting or new credential changed mid-chat sets `thinking_before` to the end:
reasoning is replayed only under the exact prefix it was written after.
Recent Claude models check this ("preserved thinking") and refuse a replayed
block whose earlier history changed; dropping a leading run of reasoning is
what they accept. Should Claude still refuse one, the request is sent once
more without any reasoning (`llm/anthropic.rs`).

Budget: `window` (`engine/fit.rs`: the model's whole window on the user's own
server; elsewhere at most 262,144 tokens, so a 1M-token model compacts near
180k instead of re-reading ~770k on every step; `context.max_tokens` sets the
cap for all models, `[tuning."provider/model"] room` for one, 0 = all of it),
`trigger = (window − output reserve) × compact_at`,
`keep_recent ≈ 8% window`. The chat's context meter shows this working window.
Token estimates are calibrated per session and model against
provider-reported usage. A chat switched to another model gets that model's
window and a quick estimate with the answer to the switch, then an exact count
(`recount`, on a copy, outside the chat's lock). If it doesn't fit, a
checkpoint is written ahead a few seconds later when the summariser runs on
the user's own server and that server answers others meanwhile and loads no
model for it (`Providers::spare_room`, `prepare_ahead`; kept in memory, used by
the next message, dropped by another switch, Stop or deleting the chat), else
with the next message. A switch while a message waits for its summary ends that
summary, and the message goes to the new model with the chat as it is. History
longer than the summariser's own window is summarised in pieces. A reply may
take a quarter of the window on an own server (at most 131,072 tokens), never
more than the prompt leaves; one cut off there goes on by itself while it gets
further, up to four times (twice on a hosted model).
One tool result is shown up to `context.max_tool_output` (32 KB) and at most
~4% of the working window (`context::tool_output_limit`: ~19 KB at 128k,
~5 KB at 32k); past twice that, the engine keeps head and tail and stores the
whole as an artifact, and `read` stops just short of it with "Continue with
offset". Pictures over ~3.6 MB or 8000 px on a side (what every provider
takes) never enter the conversation: tools get a note, attachments stay files.

Compaction order: (0) stop replaying earlier reasoning if that alone gets
under ¾ of the trigger (the bulk of a long tool loop, and no facts are lost);
(1) stub old tool output (never a loaded skill) if that gets under ¾ of the trigger; (2) otherwise
summarise the folded region with a fixed-section
prompt, iteratively updating the previous checkpoint, chunking when the
region exceeds the summariser's window, validating the result (retry once,
then the chat's own model when a utility model wrote it, then a deterministic
fallback, which the chat says in one line — history is never dropped silently) and
condensing a checkpoint that exceeds 1.5× its budget, so it stays bounded
over arbitrarily long work; (3) if the verbatim tail is still too large (one giant parallel batch),
shorten oversized outputs inside it.

Stage 2 runs ahead of time (`engine/compaction.rs`): past the trigger (or at 85% of it when the
cheap stages provably can't free enough) the checkpoint is written in the background while the
agent keeps working, and swapped in at the next step once ready; the agent waits only if the
context reaches the hard limit (60% of the way from the trigger to the window limit) first. Small
windows, where the longer verbatim tail this leaves would crowd the next round, summarise on the spot.
Stopping a turn mid-compaction saves nothing. The ledger in the checkpoint is refreshed only at
history edits (trims, checkpoints), so `task` updates in between don't change the prompt's start
(each would be a full prompt-cache miss); the agent sees its updates in its own `task` calls,
which return one line.

Invariants: the task ledger and the user's own words are never subject to
lossy summarisation; the full history stays in the store and is reachable
through `recall`; the prompt prefix is append-only between compactions.

## Providers (crates/core/src/llm, providers.rs)

| Kind | Wire | Notes |
|---|---|---|
| `openai_chat` | Chat Completions SSE | local servers, OpenRouter, Groq, DeepSeek, Gemini-compat; `<think>` and `reasoning_content` handled; reasoning replay configurable (`all` keeps caches hot); on OpenRouter (`llm/openrouter.rs`) the chat id as `session_id` (sticky provider) and, for Claude, cache breakpoints on the system prompt plus the automatic one (others cache by themselves) |
| `openai_responses` | Responses API | API key; encrypted reasoning items replayed |
| `openai_codex` | Responses API at chatgpt.com/backend-api/codex | ChatGPT subscription; signed in on OpenAI's page in the person's browser (PKCE) or with a code (`engine/signin.rs`); automatic refresh |
| `anthropic` | Messages API | adaptive thinking + effort on current models, budget tokens on older ones; signed thinking replayed; top-level cache control |

Local servers that take one request at a time share a queue by address
(`providers/local_queue.rs`). On one model, a turn can reuse the prompt cache
for up to eight requests or 90 seconds, whichever comes first. A request
already running finishes. The next request must follow within two seconds.
Ending the turn or asking the user releases the preference immediately. What
the user says to an agent at work is answered next, before the waiting
requests of helpers and other chats. With another model in the queue,
requests keep their arrival order. A local server of unknown capacity is
treated as one slot for all requests.
Titles and other chats' checkpoints wait for a two-second gap after foreground
work, memory review for three seconds. A queued title uses the latest chat prefix
and gets its minute to answer after admission. None can jump a waiting turn. A checkpoint for
the working chat itself can use its slice. A separate utility provider does
not compete for the chat's slot.

Model profiles (`profiles.rs`): per model family, matched on the id and a llama.cpp chat template's
markers: the model card's sampling (sent to the user's own servers only, in each server's field
names), size, context budget, default effort, reasoning replay, edit form, Mistral's 9-character
call ids; `[tuning]` overrides them per model. Small model mode (`engine/small.rs`) is decided with
a session's prompt and frozen with it: short prompt, core tools with flat arguments, worked examples
as the first messages, one call per reply, loop limit 3, plan reminders; `docs tools` turns the
other tools on once. See `docs/SMALL_MODELS.md`.

## Tools (crates/core/src/tools)

What each one does: [the agents' own page](../crates/core/docs/agent/tools.md).
Beside the built-in ones there are `mcp__<server>__<tool>` for connected
servers, and `lsp` when a language server matched the session's directory (`crates/core/src/lsp/`:
lazily started servers, sandboxed like `bash`, whose new diagnostics are
appended to every edit result).
Policy (`tools/policy.rs`) classifies shell commands into *block* (always
refused), *ask* (privilege, destructive, outward-facing) and allowed.
Permission modes: `default`, `ask`, `auto`, `read_only`.

## Many commands at once
Agents start as many commands as they like; what they share is the processor.
- `groups.rs`: where the service may make control groups (`Delegate=yes`; a container that owns its
  cgroup works too), the server sits in `server/`, every chat in `chats/<id>/`, and every command in a
  group below that which it joins before it runs. Stop ends a whole group, its CPU time is one file, and
  an empty group makes the kernel wake us. With the `cpu` controller every chat weighs the same, the
  server ten times that, a chat somebody has in front of them three times. Everything else falls back to
  `tools/bash/watch.rs`: one look at the process list for all commands together, rarer the longer nothing
  changes, and none while no command runs.
- `tools/bash/queue.rs`: one line for all chats. Light commands (by what they are, or because they were
  quick before) start at once. Others start while there is room, one chat after the other, the one with
  the least at work first, but whoever was passed by often enough before that. A new one, of which nobody
  knows what it needs, starts on a full machine too while hardly any of the last new ones needed the
  processor: most are over in a moment, and after two seconds it is known of each. Without room now and
  then one still comes in, so nothing waits for ever; only what still runs holds the next one up. What a
  command needed is remembered by numbers, never by its words. Only the first in line looks (twice a
  second), nobody while nothing waits. (So whoever may start nothing at all, before a restart, gets in
  line only after that.)
- `engine/commands.rs`: the wait is part of the call's gate, before the journal says that it began. So it
  is no time of the command's or the helper's, a restart knows that it hadn't started, and the chat's
  permission of the moment it starts in decides. A call waits for a minute, then its command waits on as
  a background job (kept over a restart).
- `tools/bash/queue/threads.rs`: how many threads a command is told to use, unless somebody said so. (Not
  those Claude Code runs with its own Bash: it hands on what it was started with, for hours.)
- `queue::Place` is where a command runs: always this computer for now.

## Security boundaries

| Concern | Owner | Mechanism |
|---|---|---|
| Who may connect | server | pairing codes (one active, single use, 10 min, cancelled after 3 answers counted before they're checked, brakes apart for local and network) → per-device tokens (SHA-256 stored), revocable; machines get machine logins that only serve as the machine |
| Traffic confidentiality | `crates/secure` | SPAKE2 pairing pins the server key; Noise `NK` sessions (forward secret) carry everything, so tunnels/proxies see only ciphertext; plain access is local-only (ADR-012) |
| Provider & vault secrets | engine (`auth.json`, 0600, dirs 0700) | never in prompts, logs, history or client responses; vault values reach commands only as env vars; known values and credential patterns scrubbed from tool output |
| Tessera's own files vs the agent | `sandbox.rs` + `Protected` | in-process tools refuse Tessera's data/config/app dirs (skills excepted); shell commands run in a user+mount namespace where those dirs are empty read-only tmpfs, plus a Landlock domain so `/proc/<pid>/{root,environ,mem,fd}` of outside processes and mount changes are denied; server/CLI are non-dumpable |
| Windows (no sandbox yet) | `platform/` + `Protected` + policy | in-process tools still refuse Tessera's folders; commands run unsandboxed with the account's rights (said in Settings, setup and docs), in Git Bash/PowerShell/cmd (`platform/shell.rs`), each tree in a Job Object it joins before it runs; Windows-specific risky commands ask or are refused; a Windows machine runs commands only with Full access (docs/WINDOWS.md) |
| The agent administering Tessera | policy | `tessera pair/connect/auth/secrets/config…` refused; nested `tessera` agents need approval |
| Destructive actions | engine policy | approval flow; hard blocks; session-scoped allowances keyed by rule |
| Remote exposure | operator | bind `127.0.0.1` by default; tunnels/Access headers supported end-to-end |
| Client token storage | app | Rust side only (`servers.json`, 0600); never exposed to the web view |

## Drawing on Linux (apps/tessera/src-tauri/src/linux_renderer.rs)

The desktop app draws with WebKitGTK, whose fastest way of handing pictures to
the screen doesn't work with every graphics driver. So the app tries it first:
a short-lived second process draws twelve frames, one of them with a blurred
layer, before the app opens. If that fails, the app takes shared buffers, then
the compatibility renderer. If the drawing process crashes later, the app
starts itself again once with the compatibility renderer.

What failed is remembered in `renderer-fallback` for this driver version and
display system, so a driver update tries the fast way again. Set by hand,
`TESSERA_WEBKIT_DMABUF=1`, `WEBKIT_DISABLE_DMABUF_RENDERER` and WebKit's other
switches always win.
