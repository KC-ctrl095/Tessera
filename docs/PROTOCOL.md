# Tessera client protocol

All first-party clients (TUI, desktop, Android, web) speak the same protocol.
The Rust types in `crates/proto/src/lib.rs` are the source of truth; TypeScript
bindings are generated into `apps/tessera/ui/src/proto/` with:

```sh
python3 scripts/export-bindings.py
```

## Private browser site settings

`get_browser` adds optional `private_sites`, a list of exact HTTP(S) origins.
`set_browser` accepts optional `private_sites` to replace the list (empty clears
it). The field defaults empty on old configuration and is omitted in replies
when empty. At most 128 entries are accepted. Entries must be canonical origins
without paths, queries, credentials or wildcards. Older clients can ignore the
field and older servers can ignore the request member. This list suppresses
private-site navigation approvals only, never public-to-private subrequests.
Private navigation cards use a chat-local key `browser:private:<origin>`, the
browser tool's call ID, `arguments.site`, and support AllowSession. Stop and a
closed/ended turn cancel that admission.

## Lightweight session catalog

`hello.session_list_pages` is true on servers supporting `list_session_page`.
If absent or false, use legacy `list_sessions` unchanged. Old clients still
receive complete SessionInfo rows, including task ledgers and idle job runs.

`list_session_page` takes `archived` (false by default), `limit` (100 by default,
clamped to 1–200), `before` (nullable SessionListCursor), and `include_ids` (open
tiles, first 128 IDs). The first page of chats that aren't archived also has the
last run of each scheduled task: its row says when an answer waits there. It
returns `{sessions, next_cursor}`. The cursor is
`{updated_at, id}` with a strict descending timestamp/ID keyset. A null cursor
means the catalog is complete. Cursors are not offsets or a frozen snapshot.
Live mutations arrive through existing session events. Do not replace newer
event metadata with an older in-flight page.

Rows retain SessionInfo list fields, including preview, model, usage, context,
bot/channel identity, unread sequence, pin, archive, revision and status. The
durable `task` ledger is absent. List rows must not erase a loaded chat's ledger.
Open the chat for full metadata and its newest history page. First pages also
include pinned, running/waiting, authorized private and explicitly open sessions,
even outside the recent window, and that of the unarchived ones every chat that
needs the person (`now.needs`), also from the archive: it stands on top of the
list. Extras do not move the cursor. Later pages
contain ordinary chats/channels only. Idle helpers/jobs are not in the catalog.
Open chats supply children and the jobs view fetches run history on demand.
Explicit IDs obey the same private-device visibility rule. Private summaries
are memory-only.

The UI paints the first page and restored tiles before fetching the remaining
lightweight catalog in yielding pages. This preserves older-chat sidebar search,
bot profiles and the start page without thousands of idle job runs. Archived
pages are requested on demand. Reconnect keeps rendered tiles, resyncs revision
cursors and refetches cheap metadata, not full ledgers.

`sessions.summary` and `sessions.list_kind` are maintained by triggers on every
persistent `info` write. Initialization backfills missing summaries. Private
sessions never enter this projection. The legacy full-row query stays intact.

### Order

`SessionInfo.updated_at` is the chat's place in every list: when the person last
wrote or the agent last finished. A new name, a setting, a pin or a step of a
running chat leave it alone (`revision` counts every change). A helper's is its
last entry. Chats keep the times older servers gave them.

`order_pins { session_ids }` → null: the pinned chats in the order they were
dragged into. `SessionInfo.pin_order` (optional) is a chat's place, the smallest
first; a new pin goes below the others. Absent, `created_at` stands in for it.
Ids that are gone, unpinned or private are passed over.

### What a chat is doing

`SessionInfo.now` says it in a few words written for a person, so a list, a tab
or a notification needs no request per chat. It goes out with every
`session_updated`, is kept with the chat, and is absent when there is nothing to
say. All of it is optional:

- `needs`: `[{ kind, what, since }]`, what the chat needs from the person, the
  oldest first. `kind` is `approval`, `question` or `login` (more may come),
  `what` a few words: "Delete 2 folders?", "Sign in to GitHub". What a helper
  needs stands on the chat it works for.
- `step_since`, `step_over`: since when the step in `doing` runs, and when it
  ended while the next one has not begun.
- `ended`: how a command went that ended after its turn, until somebody works in
  the chat again ("Build the planner finished, 1m 30s"). One that failed is in
  `stopped`.
- `doing`, `since`, `far`: what the agent does: the step that runs, as its own row
  says it ("Build the planner", "Reading files"), and until the next one the last;
  before the first its own newest words, else the step of its plan;
  "Writing a reply" once what it writes is longer than a note between two steps;
  since when it works on this turn, without the time it waited for the person (a
  message sent meanwhile begins it anew, and so does Claude Code when it goes on
  by itself); how far its plan is, `[the step it is at, steps]`: the one worked
  on, else the first that is stuck, else the first still to come, and nothing for
  a plan that wasn't touched in this turn. Older servers sent the steps done.
- `waits`, `until`: what of its own it waits for (helpers, its model, a usage
  limit, a time), and when that ends. A chat at rest that goes on by itself
  (`job` `wake`) says it in its agent's words ("Waiting for the training") or as
  "Waiting"; `until` is then when it looks again, absent when it goes on with the
  end of a command, or at a time Claude Code set itself. What begins its next turn
  is a user entry with author `job-wake` (none for Claude Code's own).
- `stopped`, `helps`: why the last turn ended before the work did, until the next
  one starts or the chat is rewound, and the one thing that helps. `until` is then
  when the limit that stopped it resets. The person's own Stop leaves nothing.
- `goal`: `{ reached, steps? }`, at rest only: how the goal stands that the person
  set (never one the agent wrote down for itself). Reached once every step of the
  plan is settled and every check met or not checkable; `steps` is `[settled,
  all]`, absent without a plan.
- `done`: `{ at, took, far? }`, a turn that ended while nobody was in the chat:
  when, how long it worked, and `[steps done, steps]` of a plan it left open. What
  came out of it is the chat's `preview`. The same for a command that went on after
  it and ended well: `ended` says how then. It goes with the next turn, or once the
  person was in the chat (`seen_notifications { session_id }`), on every device.

It never holds a command, a search, an address or an ID: a sentence with one in
it is left out. Clients show the first that is there, in this order: `needs`,
`waits`, what it does while `status` says it works, the commands that go on in the
background, `stopped`, `ended` with `done`, `goal`, `done`
(`apps/tessera/ui/src/lib/chatState.ts`). Older servers send none of it.

### A chat's name

A chat is named by its first message at once, and once better after the first
answer, unless the person went on writing meanwhile: from what the person wrote,
else from the answer, else "Photo" or the file's name. Never from a helper's
report or anything else the app wrote. A name the person gave stays. A schedule's
run has its task's name; when it ran, `created_at` says.

### Search

`search { query, limit? }` → `[SearchHit]`, one for each chat where somebody said
all the words, in one message or else in several and its name, the newest first.
`SearchHit { session_id, session_title, seq, snippet, ts?, count?, archived?,
output?, partial? }` is the newest message with the most of the words: `snippet` its
sentence as written, the words in «…» (quotes that were there are `"`), `ts` its
time, `count` how many of the chat's messages hold them (absent: too many to count). What a command printed
or a helper wrote is there only when no chat has all the words, marked `output`.
Where nothing has them all come the chats with some of them, marked `partial`: those
with the rarest of them first, then with the next. A word of up to three letters
counts only as a whole one there, and less than any longer one. A word is found
however it is written: "Straße" and "strasse", "für" and "fuer", an accent left
out. What a tool was called with is never found, and a snippet has no code of
drawings, no paths and no Markdown signs.
Older servers send a hit for every message, without the last five fields.

`search_files { query, limit? }` → `[FileHit]`, the pictures and files of all
chats, newest first: `FileHit { file: SharedFile, said, session_title, seq? }`.
They are found by their names and by what was written with them (`said`), or by
their kind: "photos", "videos", "recordings", "files". A picture that was sent
within a message is there too, as a `file` without a `path`; its `id` works in
`read_shared_file` (as does the one of a picture that a message only tells of,
`negotiate_pictures`). `limit` is 12 when absent. Older servers reject it.

## HTTP endpoints (server)

| Method | Path              | Auth | Purpose |
|--------|-------------------|------|---------|
| GET    | `/api/health`     | none | `{ "name": "tessera", "version": "…", "protocol": 1, "e2ee": true, "local": bool }`: used for endpoint probing; `local` says whether this request counts as made directly on the server's computer (see below; `tessera remote` uses it to catch proxies that don't say who connects). Reveals nothing else |
| POST   | `/api/pair/start` | none | Encrypted pairing, step 1 (see below) |
| POST   | `/api/pair/finish`| none | Encrypted pairing, step 2 |
| GET    | `/api/secure`     | inside | WebSocket for end-to-end encrypted sessions (apps, CLI) |
| POST   | `/api/pair`       | none | **Plain** pairing for the browser UI: `PairRequest { code, device_name }` → `PairResponse { token, device_id, server }` |
| GET    | `/api/ws`         | token | **Plain** WebSocket for the browser UI. Token via `Authorization: Bearer` or `?token=`. A login the server doesn't have gets 401 and the text `invalid or revoked token`, also without a WebSocket (a browser can't read why its socket was refused) |
| GET    | `/*`              | none | The web UI from `--web <dir>` (for a browser on the server itself). |
| GET    | `/web/…`          | none | "Open Tessera in a web browser" (off by default): the web app (`--web <dir>`, else the one built in), its API below. **404 for everything under `/web` while off.** |
| GET    | `/web/api/health` | none | As `/api/health`, for the web app |
| POST   | `/web/api/pair/start`, `/web/api/pair/finish` | none | Encrypted pairing for web browsers (see below) |
| GET    | `/web/api/secure` | inside | WebSocket for web browsers' end-to-end encrypted sessions |

Pairing codes are 8 digits, single-use, valid for 10 minutes, and only one is
active at a time. `create_pairing` and `create_voice_pairing` make one; a web
browser's login gets `unauthorized` for both. Revoking the device that asked
removes its code. Plain endpoints are refused (403) for anything that did not
come directly from this machine, unless `[security] require_e2ee = false`.
"Directly" means a loopback peer, no forwarding headers (`Forwarded`,
`X-Forwarded-*`, `X-Real-IP`, `CF-Connecting-IP`, `CF-Ray`, `Via`), and a
loopback `Host`/`Origin`. A tunnel daemon on the same host therefore does not
count.

Custom headers configured on a client (for example Cloudflare Access
`CF-Access-Client-Id` / `CF-Access-Client-Secret`) are sent on every HTTP
request and WebSocket upgrade to an **`https`** address, never to a plain
`http` one (a home address, which on another network can be anyone's). The
server ignores unknown headers. Clients follow a redirect only to the same
host (http → https allowed, never the reverse), so those headers are never
sent anywhere else. A client tries its addresses in preference order and
moves on from one that answers but fails the handshake (its key doesn't
match) or refuses the device; it reports a failure only when every address
that answered failed (fatal only if all of them failed for good). A login
without a pinned key (from before end-to-end encryption) is only used with a
loopback address.

Every response carries `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. The web UI's HTML
also gets a `Content-Security-Policy`: scripts from the server itself plus its
own inline scripts (by SHA-256 hash), images only from the server, `data:` or
`blob:` (so model output can't leak data through an image URL), no plugins,
`<base>` or form submissions, and frames only from the server itself
(`frame-src 'self'`: its board and preview pages). At most 64 `/api/secure`
sockets may be in their unauthenticated handshake at once, 8 from one address
(for a loopback peer, the client a tunnel or proxy there names in
`CF-Connecting-IP`, else the last `X-Forwarded-For` entry, counts); the first
handshake message must arrive within 5 s and the whole handshake within 15 s;
more get 503. Request headers must arrive within 10 s (a kept-alive
connection idle that long closes), and the server keeps at most 512
connections open at once, 64 from one network address (loopback counts only
toward the total). Server errors say only "internal server error" (details go
to the log).

**`/web` ("Open Tessera in a web browser",** `[server] web_access`, Settings →
Connection → Web browsers): off by default, and while off every path under
`/web` answers 404 with no body, and paired browsers' connections are closed
(at the moment it is switched off) and refused. While on, it answers only over
https, as a tunnel or proxy on the server's own computer says (`X-Forwarded-Proto:
https` or `Cf-Visitor: {"scheme":"https"}` from a loopback peer; anything else
on the network could claim it), or to a browser on the server itself; plain
http from elsewhere gets 403 (a page that came over plain http could have been
changed on the way). Its API answers only requests from the app's own page:
`Origin` must be the host asked for (`Host`, or `X-Forwarded-Host` from a
loopback peer); browsers always send it with these. Everything under `/web`
also gets `Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Resource-Policy: same-origin`, a `Permissions-Policy` (camera
and microphone for the app only; no location, payment, USB, serial, HID,
Bluetooth, screen capture or security keys), `X-Robots-Tag: noindex`, HSTS
(over https) and `Cache-Control: no-store` on the API. The page's policy is
stricter than the local web UI's: `default-src 'none'`; scripts from the
server and the page's own inline script (by hash); `connect-src 'self'` plus
the page's own WebSocket address; no frames in or out (`frame-src 'none'`,
`frame-ancestors 'none'`); no workers, plugins, `<base>` or forms. Visual
whiteboards and HTML previews aren't shown there (their pages are served only
on the server's own computer, outside the end-to-end encryption). `/web`
(no slash) redirects to `/web/` while on. A server built with
`TESSERA_WEB_APP=<built web app>` (the installer and release script set it)
carries the app itself; `RemoteStatus.web.available` says whether there is
one.

Pairing limits cut both ways: while a code is active, anyone who can reach the
server can use up its 3 attempts or the network's 10-failure / 60-attempt
window and so delay pairing (never break into it). Pairing from the server's
own computer (a direct local request) has a window of its own, so it keeps
working. Existing devices are unaffected. Create a
new code, or restart the server to reset the window; put Cloudflare Access in
front of a public tunnel so strangers can't reach the endpoints at all.

## Rust client transport and request admission

Desktop/Android shells and the CLI use the Rust client. With the server's key
pinned it opens an address right away (the key, not a health check, tells the
right server): after the socket is open and the login is answered it may ask,
three turns in all after TCP. An address that takes the connection and then
says nothing for 5 seconds counts as nobody there. `GET /api/health` is asked
only after a failure, for the words of its message, and before a login on this
computer without a pinned key. Its reader runs while
frames are being written. No inbound activity for 40 seconds closes the link
(regardless of outgoing progress). Foreground probes have a fixed 2.5-second
ceiling starting only after their Ping is flushed, or reconnect immediately
after more than 20 seconds without input. Ping/Pong controls pass between
complete upload frames on both plaintext and Noise links.
Only inbound activity renews read liveness. The independent write watchdog
closes after 40 seconds without successful nonzero socket writes below TLS.
Close interrupts both sides. These are local policies, not wire-format changes.

The client admits at most **128 outstanding requests** and **16 MiB of serialized
ordinary request bytes**, plus **one larger request** queued or in flight. The
per-request ceiling is derived from the server's shared **50 MiB raw attachment
limit** (25 MiB per file), base64 expansion plus 1 MiB for JSON/metadata, about
68 MiB serialized. The same derived ceiling bounds server plaintext and Noise
request reassembly. Large requests acquire their exclusive lease before a
shared count slot, separate from the ordinary 16 MiB pool, so waiting large
producers cannot exhaust ordinary count admission. Retained admitted request
data is bounded by that pool plus one maximum plaintext message. Noise encrypts
only the next chunk as its frame is sent, never a full second ciphertext copy.
The send adds at most one 65,535-byte ciphertext frame and a 65,519-byte temporary
plaintext scratch during sealing (about 128 KiB, plus socket/TLS buffers).
Caller-owned input still exists during JSON encoding and while admission waits,
so this is not a total-process peak-memory guarantee. A second large RPC waits
within its existing timeout, a second large post returns Busy.
One shared lease covers queue, disconnected work, active frame and an RPC
awaiting its reply. It is not counted twice on reconnect.
RPC admission backpressure, connection wait and reply share the caller's one
timeout. Cancelled or expired queued RPCs release their JSON and permits without
waiting for a blocked writer. Aborting an active partial frame drops the socket
rather than reusing corrupted framing. Shutdown clears unsent work and wakes
blocked admission. Caller-owned requests waiting to be admitted are not copied
into a second encoded client buffer. This bounds client-owned requests, not all
memory held by arbitrary external callers or protocol/TLS frame overhead.

Client Plain message/frame reception and Noise reassembly use that same request
ceiling plus a 4 MiB response-envelope allowance (75,147,948 bytes). Plain frame
reception matches the server's outgoing single-message frame; Noise remains
chunked. A maximum admitted content entry therefore fits as an echoed event.
Attachments that remain inline images are echoed as image content; ordinary
files have saved-file notes and downloadable file offers instead of base64 echoes.
Snapshots are measured before JSON encoding. When several large bodies would
exceed the response budget, older bodies become explicit "too large to show here"
display stubs saying the full message is kept on the server. The newest fitting
entry stays complete, queued display text is bounded too, and exceptionally long
histories keep a bounded tail. Sequence identities and durable server history
are unchanged, private content is never exported to disk by stubbing, and huge
session/approval metadata returns an API error instead of disconnecting clients.
Stubbed bodies cannot currently be fetched separately read-only (including private chats).
Bounded entry/range retrieval is a follow-up, not part of this protocol.

`Client::post` does not wait for space. It returns `Busy` if the count, ordinary
byte budget or exclusive large-message slot is full, `BadRequest` for a request
over the raw/serialized server limits and an error after Close.
Rejection means **not queued**. Callers must surface the error, never silently
drop a mutating request. An admitted post waits through reconnects until first
send, is never replayed after a partial/complete send, and has no delivery
acknowledgment; use an RPC when an answer or timeout is required. Shell login
retirement reports admission errors and keeps its token for a later admission.
## Work state and context (Claude/native parity)

`SessionInfo.revision` is the monotonic revision of the whole public/internal
session snapshot. `session_updated { session }` carries it in the session,
as do RPC info/snapshot responses. Older servers omit it (treat as 0), so
its TypeScript binding is optional. A server conditionally persists info and
internal state together and skips publishing an accepted older write once
the live revision has passed it. Revision watermarks belong to a connection
epoch: a new connection's authoritative bootstrap replaces cached info and
sets its baseline (0 when omitted), including a rollback to a legacy server.
Within that connection, clients ignore lower revisions in delayed events/RPC
responses; equal revisions apply. Prior-connection responses are rejected by
the generation guard. A stale helper-settings write changes nothing,
publishes nothing and returns `conflict` with a plain reload-and-retry message.

`SessionInfo.background_jobs` is the count of running background commands
owned by this chat, whether local or on a machine. Finished commands and
machine jobs with unknown outcomes are not counted. It is omitted at zero
and by older servers. The count is live only and is not restored on restart.
Count changes arrive in `session_updated`, not in command output events.

`SessionInfo.commands` names them: `{ call_id, what?, since, waits? }`. `what`
is said as the command's step says it and is absent where nobody described the
command; it is never the command itself. `waits` means that no processor is
free for it yet. The list is absent from older servers: clients then say the
number in `background_jobs`. What a command prints from there on comes as
`tool_output` of its call, and `SessionSnapshot.background` holds what each has
printed so far. Claude Code's own commands are listed without output, because
its protocol names only the output file.

A `tool_output` chunk brings whole lines, and what there is of the last one after
half a second, without an end that a stored password could begin with. One that
begins with `\r` writes the line that stands there anew (a progress bar).

`stop_command { session_id, call_id }` → bool stops one command, in the turn or
in the background; false means that it had ended already. The agent reads that
the person stopped it and goes on. Tessera's own commands can always be stopped
that way, those of Claude Code while their call is in `SessionInfo.stoppable`
or in `commands`. `ServerInfo.commands` says that a server has all of this.

`SessionInfo.local_model_wait` is optional text for the running line while a
turn waits for a local model. It names no other chat. Status stays `running`
(or `compacting`) and Stop still works. Admission or cancellation clears it
in `session_updated`. Reopening a waiting chat gets it in the snapshot too.
`SessionInfo.waiting` is the same for anything else a turn waits for: a
model that is asked again ("Claude Opus is busy, trying again (2 of 5)", with
the name its provider gives it) or a sign-in that renews. It stays between the
tries, until the model answers. It is live only,
omitted when there is nothing to say and by older servers; no notice is
written to the chat for it. `SessionInfo.retry_at` (epoch ms) goes with a
model that is asked again and says when.
`try_again { session_id }` → `SessionInfo` asks it at once. After a turn that
failed (status `error`) the same request goes on from what the chat holds,
without a new message; in any other state it changes nothing. Claude Code
does its own retries: there only the second half applies.
`server_info.try_again: true` says that the server knows the request.

`get_ready { session_id }` → null says that someone writes the next message of
this chat, and nothing of what. A chat that runs in Claude Code has it started
by the time the message is sent; anywhere else, and wherever something speaks
against it, nothing happens. No entry, no event and no error tells of it, and
no model is asked. An app sends it with the first letter of a message, and
never waits for the answer. (Another choice of model or settings with
`update_session` needs no second one.)
`get_new_chat_ready { cwd?, model?, bot_id?, thinking?, permission?, fast?,
subagents? }` → null is the same for a chat that doesn't exist yet: what
`create_session` and `update_session` are given when it is made. It is made by
those alone, and nothing shows of it before. Sent again after another choice:
each device has one such chat, and the last one counts.
`server_info.gets_ready: true` says that the server knows both.

A turn that failed ends with a notice of level `error`. Its first line is for
the person ("Claude Opus is busy."); what follows is what the provider
said, for who asks. Older servers write one line ("Model request failed: …").

`SessionInfo.context` adds optional `source: "reported" | "estimated"`.
It labels **current context**, not cumulative billable usage. Older payloads
without `source` still decode (displayed as estimated). Claude's reported count
comes only from the documented correlated `get_context_usage` response
(`totalTokens`, `maxTokens`); unsupported/timed-out controls use an estimate.

`EntryBody::Compaction` adds optional/default-false `external`. `true` records
an engine-reported opaque boundary: `summary` is empty, `first_kept_seq` is 0
(no local history is hidden), and an unavailable token count is 0, not a claimed
exact reduction. The UI uses the same card/status as native but explicitly says
Claude's private summary is unavailable. Native entries retain `external=false`.

Claude links persist a default-empty ledger version (hash of the complete native
`TaskLedger`); changed/cleared work state is sent as user context, never by
rewriting a frozen system prompt. The task tool, `/goal`, criteria/evidence,
constraints and plan use the same protocol and storage as native. Legacy CLI
`TodoWrite`/`Task*` entries remain history only. No migration deletes old data.
The internal JSON key is `confirmed_ledger_version`: a successful input-channel
send is pending, not proof of receipt. A main-chat `isReplay` acceptance must
match the caller-supplied input UUID, exact role/content, and FIFO pending head
before both ledger version and resume-entry boundary advance. Synthetic, child,
foreign and duplicate replays do not advance them. Output after an unaccepted
input cannot move the resume boundary past it. Failed/untaken sends persist an
empty delivery version, so continue/restart sends the full current ledger plus
unseen work. Pre-fix `ledger_version` JSON values are deliberately not trusted;
old links retain their CLI session/context, but get one full ledger resend.
A change the agent makes itself with `task` counts as confirmed: it is not told
back.
UUIDs stay in stdin/replay transport metadata, not prompt text. The SDK contract
supports them. The tests use a stand-in for Claude Code.
Unchanged Claude Code work state is a one-line hash/version marker. The first
message after a compaction carries all of it. A full copy sent with a command
(`/compact`, a skill) confirms no version, so the next message has it again. Native
in-place checkpoint nudges do the same when their cached checkpoint already
holds that ledger; a replacement checkpoint still carries one bounded full copy.
`TaskLedger.archived` is optional (`{section: {count, artifact}}`), defaulting to
empty for older clients/ledgers. New ledger updates cap each live text section at
2,048 bytes. Whole older/pruned decisions/artifacts/notes and settled plan/criteria
items go to session-owned recall artifacts; oversized active requirements cause
an update error, never automatic removal/truncation. Legacy active state is kept
until explicitly revised. Archive JSON bundles contain `section`, `items` and
`previous_artifact`. No entries or
artifacts are deleted by pruning. Archive chains follow the existing recall
ownership/private-chat rules and are removed with their owning session.

## End-to-end encryption

Apps and the CLI encrypt everything to the server itself, above TLS, so a
proxy that terminates TLS (a Cloudflare tunnel, a reverse proxy, an
inspection box) only relays ciphertext. It can still see timing, message
sizes, and your Access headers. Implementation: `crates/secure`; types:
`tessera_proto::e2e`.

**Pairing** uses SPAKE2 (Ed25519 group, identities `tessera device` /
`tessera server`) with the 8 digits of the pairing code as the password:

1. `POST /api/pair/start { pake }`: the device's SPAKE2 message (base64).
   The server answers `{ pairing, pake }` for the active code, whether or not
   the device used the right one, and the same way when no code is active
   (the finish then fails as a wrong code).
2. Both sides derive `HKDF-SHA256(salt "tessera pairing v1")` →
   `device to server` / `server to device` keys (ChaCha20-Poly1305, random
   nonce prefix).
3. `POST /api/pair/finish { pairing, sealed }` where `sealed` = `PairHello {
   device_name, machine? }`. Opening it proves the device knew the code. The
   server replies `{ sealed }` = `PairGrant { token, device_id, server_key,
   server, machine? }`, and opening that proves the server knew it too.
   `machine: true` (sent by `tessera node enable '<link>'`) makes the token a
   machine login (see Machines), and the grant says so; servers from before
   ignore it and make an ordinary device.

**Web browsers** pair the same way through `/web/api/pair/start` and
`/web/api/pair/finish` (an attempt finishes through the door it started at),
with `PairHello.device_key`: the public half (base64, an uncompressed P-256
point, 65 bytes) of a key the browser made with Web Crypto as
non-extractable, kept in IndexedDB as a key object (no script can read it
out). Without one the finish is refused (400). The device is kept as a
browser (`DeviceInfo.browser`); its token works only at `/web/api/secure`,
together with a proof of the key (below), never at `/api/secure` or
`/api/ws`, and the apps' tokens don't work at `/web/api/secure`. The web door
has a budget of its own (10 failures / 60 attempts per 10 minutes) and one per
address (5 failures / 10 attempts), so strangers there can't hold up the apps'
pairing or each other.

Someone in the middle learns nothing from a transcript and gets exactly one
guess per attempt. The server cancels a code after 3 answers that failed
(each is counted before it is checked), and allows 10 failures and 60
attempts per 10 minutes, apart for direct local requests and the network. The device pins
`server_key` (X25519, 32 bytes). Its fingerprint (first 10 bytes of
SHA-256, hex) is printed by `tessera pair` / `tessera serve` and shown in
the app.

**Sessions** use Noise `NK_25519_ChaChaPoly_BLAKE2s`, prologue
`tessera/e2e/1`, against the pinned key over `GET /api/secure`:

1. Device → server: handshake message 1 (binary frame). It may stand in the
   address too, `?first=<base64, with + and / as %2B and %2F>`: the answer
   then comes with the open socket, a round trip earlier. The device sends it
   as the first frame all the same, for older servers, which don't
   look at the address. One that differs from the address ends the
   connection. It holds a key made for this one connection and no secret, so
   it may stand in a proxy's log.
2. Server → device: handshake message 2. If the server can't read message 1
   (usually because the device pinned another key), it closes with code
   **4001**.
3. From then on every WebSocket binary frame is one Noise transport message
   (≤ 65 535 bytes). Its plaintext is `flag ‖ data`, where flag `1` ends a
   message and `0` means more follows; `3` and `7` end a packed one (below).
   Reassembled messages are capped at 64 MiB. Nonces are implicit counters,
   so any tampering, reordering or replay ends the connection.
4. The first message is `SessionAuth { token, proof?, unpacks? }`, sent after
   the handshake so the token has forward secrecy. A web browser adds `proof`:
   its key's signature (ECDSA P-256 with SHA-256, `r ‖ s`, base64) over
   `tessera browser login v1` (`e2e::BROWSER_PROOF`) followed by the Noise
   handshake hash, so a login works only with the key and only for that
   session. The reply is `SessionAuthReply { ok, error? }` (a browser's login
   without a valid proof gets the same refusal as an unknown token; while web
   access is off, every login at `/web` is refused with "Web browser access
   is turned off on this server.", and the page keeps its pairing). After
   that the connection carries the JSON messages below. A device needn't wait
   for the reply with its first questions: a refused login ends the connection
   before any of them is read. The apps wait with whatever changes something
   until the reply came.

**Packed messages.** `SessionAuth.unpacks: { from, words? }` says that the
device opens packed messages and from which length on (in bytes) it gains by
them. The server may then send a message as raw deflate (RFC 1951), sealed
like any other; flag `3` instead of `1` ends it. A device that said the number
of the protocol's words it has (`words: 1`, `crates/secure/src/words.txt`) may
get flag `7`: the same with these words in front, as if they had been said
before, which halves a small event. The words are part of the program and the
same for everybody; other words get another number.

- **Every message is packed by itself**, never with anything of another one.
- **No text gets shorter because of another one in its message.** The packer
  goes over the message with zeros in place of every text, then packs each text
  by itself (`crates/secure/src/pack.rs`); one after the other that is a stream
  like any, and a device needs to know nothing of it. A text is every string,
  except under a few names that only ever hold the program's own words and ids
  (`OURS`); a value with a shape of its own (`arguments`, `details`, `geometry`,
  `opaque`) is one as a whole.
- Only named answers and events are packed (`crates/server/src/packing.rs`):
  chats, lists, notes, boards. Never an answer with a credential in it
  (pairing codes, access headers, sign-ins), a terminal, a web view's
  pictures or anything for a machine.
- What is packed already (pictures, sound, files) goes as it is, and so does
  whatever packing would make less than an eighth smaller.
- An opener refuses packed messages it didn't ask for, and unpacks at most
  what a message may have in all (the limit of reassembly): a small message
  that would grow beyond it ends the connection at that point.
- Devices don't pack what they send. Older servers ignore `unpacks`, older
  devices never get a packed message. The Rust client asks for it from 100
  bytes on and not on this computer (loopback), the web app from 2,048 on.

A client with a pinned key never falls back to plaintext. Text frames on an
encrypted connection end it.

## WebSocket framing

Text frames containing JSON.

Client → server (`ClientMessage`):

```json
{ "id": 12, "method": "send", "params": { "session_id": "…", "content": [{ "type": "text", "text": "hi" }] } }
```

A `send` may include `voice: true` in `params` when the user sends a turn from
hands-free voice conversation. Omit it for typing and ordinary dictation. Older
clients omit it and older servers ignore it. It changes only the wording
requested from the model for this turn. The user's message in history and
on other devices is unchanged.

A `send` can also include `client_id`, an opaque correlation ID of 1 to 64
hex digits or hyphens. It is returned on the resulting user entry (including
history snapshots) and, for a queued send, on the queued row. Match it in the
same chat when a reply is lost. A chat remembers the ids of the last 64
messages it took, also over a restart and after a message was read or taken
back: the same `client_id` again answers `null` and does nothing, so a client
that never got the answer can send again. Older clients omit it. Servers
before 0.3.0 take the message again: look at the history and the queue first.

Server → client (`ServerMessage`), one of:

```json
{ "id": 12, "result": null }
{ "id": 12, "error": { "code": "not_found", "message": "…" } }
{ "event": { "type": "entry_added", "session_id": "…", "entry": { … } } }
```

The first request on a connection should be `hello`; others may follow at once,
without waiting for its answer. Every authenticated connection may receive
**all** events (the harness is single-owner); clients filter by `session_id`. A
machine's connection (`tessera node`) receives none of them.

`follow_chats { session_ids }` → `true`: from then on what is said and done in a
chat comes only for the chats this connection holds, which are the ones named,
those it asks for (`get_session`, `get_session_page`) and those it creates. Of
every other chat comes what a list of chats and a notification need:
`session_updated` without `task`, `entry_noted { session_id, seq, call_id? }`
instead of `entry_added` (notices and helpers' reports come whole), of
`stream_delta` the first of each part, empty, and no `tool_output` or
`entries_changed`. Everything else comes as ever. Opening such a chat brings its
words with the snapshot. Sent again it names all of them anew; more than 4,096
chats mean every chat. A connection that never sends it gets everything, as
before. Older servers answer it with an error, which the apps ignore.

`stream_delta` events batch text, thinking and tool-call progress for about
40 ms. A tool-call start, `stream_ended` and errors go out at once. Tool deltas
carry no partial input text. Optional `input_bytes` is the cumulative size of
uncommitted argument JSON, not its content, and is omitted for secure entry.
`streaming.input_bytes` stores those totals by block index for reconnects.
`summary` on thinking deltas (and the snapshot's `thinking_summary`) marks a known
user-facing Claude Code summary. An absent flag does not authorize a preview.
Older clients ignore the optional fields.

A connection whose device reads slowly (a phone asleep with its connection
open, a slow link) is never waited for: once more than about 1 MB of events
waits to be sent to it, it misses events until it has caught up, and then
gets `resync` after both its queued socket events and its broadcast backlog
drain. Replies to its requests always arrive. A client recovers open chats from
the last sequence covered by a successful snapshot, not the newest live entry.
A later delivered entry does not prove that earlier entries arrived. An explicit
resync during an in-flight snapshot must arrange another fetch after it, including
first loads and the final bounded snapshot/event race retry. Foregrounding fetches
open chats once even if their cached status says idle. There is no idle-chat
polling loop. The dropped events may have told of anything, so a client also asks
for its lists again as on a new connection (chats, bots, tasks, notes, models),
but not more often than twice a minute: on a slow link they are part of the load.

`memory_report` → the server's account of its memory (the shape is the
server's own, read by `tessera doctor`): the process's private and resident
memory, the allocator's bytes in use and freed-but-held, events waiting per
connection, the sizes of its caches and background commands, the model requests
whose reply is awaited and private chats (kept only in memory). What is in use
beyond all these is said too: when that grows, something keeps memory unseen.

## Resynchronisation

Persisted history (`Entry`) carries a per-session `seq`. Streaming deltas are
not persisted. After any reconnect a client calls
`get_session { session_id, since_seq: <last seq it has> }` for each open
session; the snapshot contains missed entries, the in-progress `streaming`
message (if a turn is running), pending `approvals`, the `queued` messages
and `children`: the subagent sessions the chat started, as they are now
(subagents aren't in `list_sessions`; older servers leave it out). Clients
replace what they know of the chat's subagents with it, so every device counts
the same ones, in their current state (one stopped by a restart isn't shown
running). A snapshot older than the newest session revision can fill missing
history but must not restore its old streaming, tool, approval or queue state.

Snapshots also include `history_revision` (default `0` when absent). A
conversation rewind or an in-place entry rewrite increments it atomically with
the history change. Sequence
numbers can then be reused, so a reconnecting client must compare the revision
with its last **full** history snapshot, not just compare `last_seq`. If it
changed, discard incremental history and history-derived caches, and fetch
`get_session` without `since_seq`. Keep local drafts and pending sends. Older
clients ignore this additive field; older servers remain usable with revision
`0` and the existing shorter-history fallback.

### Bounded display history

New clients may open a large chat with
`get_session_page { session_id, before_seq?, limit? }` instead. This opt-in
request returns the same `SessionSnapshot` metadata and live state, but only
the newest display page strictly before `before_seq` (or the newest page
when it is absent). Entries are always in ascending sequence order. `limit`
defaults to 120 and is clamped to 1–200. Stored bodies have a soft 512 KiB
budget per page. At least one entry is returned when one exists, even if
that entry alone is larger. The existing overall response limit still applies.

A paged snapshot includes optional `history_before` when older rows remain.
Use it as the next exclusive `before_seq`, then prepend that page. The cursor
is based on stored rows, including hidden protocol entries, so an empty
visible page can still have a continuation. Stop only when the cursor is
absent. Never calculate the next cursor by subtracting a page length.
Concurrent appends do not change any earlier page boundary.

Compare each page's `history_revision` with the installed baseline. If it
changed, discard the page and open a new newest page. Ignore responses from
an earlier connection or baseline. Older pages only supply history and must
not replace current streaming, approvals, queues or session status. Ordinary
reconnects still use `get_session { since_seq }` to preserve the installed
prefix and retrieve all missed newer entries. A changed revision starts a
new paged baseline.

`get_session` is unchanged for older clients. `history_before` has a serde
default and is omitted on full/incremental snapshots. Older servers reject
the new request as an unknown method/variant. New clients then fall back to
`get_session` and treat the absent cursor as complete history. Paging only
bounds display work. Durable history, recall, forks and model context are
not shortened or rewritten.

## Session lifecycle

`idle → running → (awaiting_approval ↔ running) → idle`. `compacting` may occur
before or during a turn. If the server restarts mid-turn the session becomes
`interrupted`; sending a new message resumes it and any tool call whose outcome
is unknown is reported to the model as uncertain rather than silently retried.

Before Claude Code first runs in a folder that brings a setup of its own, an
approval with `tool: "folder_setup"`, an empty `call_id` and `once: true` asks
about it: the first line of `summary` is the question, the rest what would start.
`folder_setup { session_id, used? }` → `boolean | null` reads or changes the
answer for what the folder holds now (null: it brings nothing, or the chat isn't
on Claude Code).

## Tauri bridge (desktop + Android app)

The web UI inside the Tauri app does **not** open sockets itself. The Rust side
(`tessera-client`) owns connections so it can attach custom headers, switch
between LAN and remote endpoints, and reconnect in the background.

Commands (`invoke`):

| Command          | Args                                   | Returns |
|------------------|----------------------------------------|---------|
| `servers_get`    | –                                      | `ClientConfig` |
| `servers_save`   | `{ config: ClientConfig }`             | `null` |
| `server_pair`    | `{ endpoints: string[], headers: Record<string,string>, code: string, deviceName: string, name: string }` | `SavedServer` |
| `server_pair_link` | `{ link: string, deviceName: string }` | `SavedServer` (from a scanned `tessera://pair` QR code) |
| `server_connect` | `{ id: string }`                       | `null` (status arrives as events) |
| `server_disconnect` | –                                   | `null` |
| `rpc`            | `{ request: Request, serverId: string, epoch?: number }` | result JSON or rejects with `ApiError` |
| `app_resumed`    | –                                      | `null`: check the connection now (call on `visibilitychange`, `focus`, `online`) |
| `device_report`  | –                                      | `{ computer, host, manufacturer, model }` (each `string \| null`): computers give their key (`tessera_secure::computer_key`) and name, phones their maker and model (Android system properties), for `device_hello` and the name suggested when pairing |
| `local_server_detect` | – (desktop only)                  | `{ available, running, url, saved }` |
| `local_server_start` | `{ autostart: boolean }` (desktop only) | server id: starts `tessera serve` (or installs the login service), gets a device token from the local store and connects |
| `notifications_get` | – | `NotificationsState` |
| `notifications_set` | `{ settings: NotificationSettings }` | `NotificationsState`; asks the OS permission when notifications are turned on (or never asked yet), offers the battery exemption when `keepAlive` becomes `"always"` (Android) |
| `notifications_request_permission` | – | `NotificationsState` (shows the OS prompt if it still can) |
| `notifications_test` | – | `NotificationsState`, after showing a sample notification; rejects if notifications are blocked |
| `notifications_seen` | `{ sessionId: string }` | `null`: the UI shows this session, withdraw its notification |
| `notifications_take_opened` | – | `string \| null`: session of a notification tap in the last minute (call once at startup) |
| `messages_unsent` | `{ count: number }` (phones only) | `null`: so many messages of the person wait for the server. While one does, a phone that is put away keeps trying as it does for an agent's work (see Notifications) |
| `notifications_open_settings` | – (Android only) | `null`: the system notification settings for the app |
| `file_download` | `{ id: string, name: string, mime: string, size: number, ask?: boolean, private?: boolean }` | `{ name, location, place }`: fetch a shared file (`read_shared_file`, 512 KiB pieces, 4 in flight; progress as `tessera://download { id, received, size, waiting }`, `waiting` while the connection is gone) and save it into Downloads (Android: media store; Android 9 and older: the system "save as" screen), or with `ask` on Linux where the GTK/portal save dialog says (rejects `cancelled`). What the player or an earlier try got is not fetched again; a `private` chat's file leaves no copy behind. A file that is already being saved isn't saved twice: the call waits for that save. The save belongs to the app, not to the page or the connection: it goes on when the connection is back, and after a restart of the app (within a day; not with `ask`, not for a `private` chat). A file of the same name in Downloads is never replaced |
| `file_download_stop` | `{ id: string }` | `null`: stop that download (it rejects `cancelled`); what is here stays for the next try. Once everything is here and it is being put into its place, nothing stops it any more |
| `file_saves` | – | `[{ id, name, mime, size, received, waiting, saved?, error? }]`: the saves on their way and how those ended that this run of the app knows of, for a page that was loaded anew |
| `media_open` | `{ id: string, mime: string, size: number, whole?: boolean, deep?: boolean }` | `string`: where the page's player finds a video or a recording while it still arrives: `http://127.0.0.1:<port>/media/<token>/<type>` on this device (GET and HEAD, one range), the pieces a player asks for first, all of it once it plays (`whole`, until `media_rest`). Rejects other types, files over the cache's size (1 GB, phones 512 MB) and, on Linux with NVIDIA's driver, `deep` colours; the page then plays it from its own memory or shows the file's card |
| `media_rest` | `{ id: string }` | `null`: nobody plays it any more: only what a player asks for, or a save, is still fetched |
| `file_open` | `{ location: string, mime?: string, reveal?: boolean }` | `null`: open a file `file_download` saved (only those), or show it in its folder (desktop) |
| `battery_optimization_request` | – (Android only) | `NotificationsState`, after the system "run in background" dialog |
| `local_server_restart` | – (desktop only) | `null` once the server on this computer is back (reinstalls the login service, or restarts the server this app started) |
| `local_server_keep_running` | – (desktop only) | `{ supported, installed, running, system }` from `tessera service status --json`: whether the server on this computer starts when the user signs in ("Keep Tessera running"; `system`: a Linux system service only root changes). An older `tessera`: all false |
| `local_server_set_keep_running` | `{ on: boolean }` (desktop only) | as `local_server_keep_running`, once the server answers again: `tessera service install --replace` (Linux: `--no-linger` too) or `uninstall` followed by starting the server for this session (it runs until the computer restarts). The server restarts once (cleanly: chats carry on) and the app reconnects |
| `board_frame_url` | `{ id: string, version: number }` | URL of an HTML whiteboard on its own origin: the `tessera-board` scheme on phones, a token-guarded loopback server on desktops (add `?theme=light` for light; keep the query) |
| `board_local_url` | `{ id: string, external?: boolean }` | `http://127.0.0.1:<port>/…?__tessera=<token>`: this device's proxy to a `local` board's web app; with `external` (opening it in the browser) the host is the proxy's own `<random>.localhost`, so it shares no cookies with other services on 127.0.0.1. The proxy answers only to those two names |
| `this_computer_status` | – (desktop only) | `{ node: NodeStatus \| null, appServer: string \| null, serverHere: boolean }`: this computer as a machine (`tessera node status`; `node` null without the `tessera` program). Starts the app's own `tessera node run` if it is on and nothing runs it |
| `this_computer_enable` | `{ on: boolean }` (desktop only) | as `this_computer_status`: `tessera node enable --yes` (without a `tessera connect` login, the node gets this app's pairing over stdin) or `disable` |
| `this_computer_scope` | `{ scope: MachineScope }` (desktop only) | as `this_computer_status`: `tessera node scope --set … --yes` (the page confirms widening first) |
| `this_computer_service` | `{ on: boolean }` (desktop only) | as `this_computer_status`: `tessera node service install --no-linger` / `uninstall` ("keep it on in the background") |
| `this_computer_log` | `{ limit: number }` (desktop only) | `NodeLogEntry[]`, newest first (`tessera node log`) |
| `this_computer_admin_password` | `{ password: string \| null }` (desktop only) | as `this_computer_status`: `tessera node admin password --stdin` (checked with `sudo`, kept on this computer only, owner-only; passed on stdin, never in arguments) or, with `null`, `tessera node admin forget`. `NodeStatus.admin_password` says whether one is saved |
| `this_computer_stop` | `{ stopped: boolean }` (desktop only) | as `this_computer_status`: `tessera node stop` (what the Stop bar does) or `resume` (only on this computer). `NodeStatus.stop_bar` (Windows, desktop control on): the Stop key, or why the bar couldn't start |
| `this_computer_name` | `{ name: string }` (desktop only) | as `this_computer_status`: `tessera node name` (what agents and approvals call this computer; 1 to 60 characters, one line) |
| `this_computer_list_dir` | `{ path: string }` (desktop only) | `DirEntry[]` of a folder on this computer (the folder picker for This computer) |
| `this_computer_home` | – (desktop only) | this computer's home folder |
| `clipboard_image` | – (desktop only) | `{ mime, data, width, height } \| null`: the clipboard's image as PNG (base64), read from GTK's clipboard on Linux (WebKitGTK gives pasted images to no page). The composer asks only while handling a paste |
| `clipboard_files` | – (desktop only) | `{ files: [{ name, mime, data }], skipped: [{ name, reason }] }`: the files copied in a file manager, read on Linux (WebKitGTK hands the page neither the files nor their paths): the local `file://` links of the clipboard's `text/uri-list`, else of `x-special/gnome-copied-files`; regular files only, at most 10 of up to 25 MB each (`data` base64). `reason` for those left out: `folder`, `too large`, `unreadable`, `limit`. Empty when the clipboard names no files. The composer asks only while handling a paste, before `clipboard_image` |
| `dropped_files` | – (desktop only) | as `clipboard_files`, for files dragged in from another app and dropped on the composer (WebKitGTK gives the page only their links; the shell notes the local links of the last drag over the window, for two minutes). Each drop is read once |

Events (`listen`):

| Event             | Payload |
|-------------------|---------|
| `tessera://event` | `Event` |
| `tessera://events` | `[when, Event][]` (Android): what came while the app was away, `when` in ms |
| `tessera://status`| `ConnectionStatus` |
| `tessera://open-session` | `{ sessionId: string }`: a notification was tapped |
| `tessera://servers` | –: the shell changed the saved servers itself (a server's `endpoints`/`headers` after `get_server_route`); read them again with `servers_get` |

Where WebKit draws the page (Linux, macOS, iOS) `tessera://event`, `tessera://status`
and `tessera://servers` are not emitted, the page asks for them:
`page_events { page: 0, after: 0, unseen: false }` starts to read, `page_events { page,
after, unseen }` waits for what came after that. Both answer `{ page, after, news:
[[name, payload]] }`, in order and about 64 KB at a time. An event that waited longer than
0.1 s comes as `tessera://events`, `[[when, Event]]`, `when` in ms: the page reckons from
that how long a step took. `unseen: true` says that nobody sees the page (minimised, on
another workspace) and no voice is on. Then `session_updated`, `entry_added`,
`entry_noted`, `entries_changed`, `stream_started`, `stream_delta`, `stream_ended`, `tool_started`,
`tool_output`, `queue_changed`, `job_updated`, `browser_frame` and `machines_changed
{ activity: true }` come together, once a second and up to 2 MB, and anything else at once
with all that came before it. `page_seen` says that somebody looks again. `null` means there is nothing
to read here:
`listen` (Windows, Android), or a page loaded later reads now. An answer that was
lost comes again to the same question. A page more than 8 MB behind misses events
and gets a `resync` instead. `rpc` holds its answer back, half a second at most,
until the page has taken the news that came before it.

On Android `stream_started`, `stream_delta`, `stream_ended`, `tool_started`, `tool_output`,
`entry_added`, `entry_noted`, `session_updated` and `machines_changed { activity: true }` wait
in the shell while the app isn't on the screen: each script wakes the web view's processes,
for a page nobody sees. They come as one `tessera://events`, all of them and in order: before
anything else the page is told, when it asks something (nothing waits until the answer is
there), after 30 seconds or 64 KB, and when the app is back. A `session_updated` that says
something new about where the chat stands (`status`, or `needs`, `done`, `stopped`, `ended` in
`now`) goes at once.

`rpc` requires the saved ID of the server that owns the app's current
workspace. The shell refuses the call if the installed client is for a
different server. The connected `tessera://status` includes an `epoch` for the
exact native connection. Supplying it to `rpc` rejects the call if that
connection is no longer current. Transient voice requests use this path rather
than waiting for a reconnect. Ordinary requests can omit the epoch.

Android also dispatches `tessera:content` on the page's `window` (a DOM
`CustomEvent`, not a Tauri event) with `detail: { items: [{ mime, data }] }`
(base64) when a keyboard inserts images (its clipboard, GIF or sticker
keyboards); the composer being typed in adds them as attachments. See
`vendor/README.md` for the web view patch this needs.

```ts
type SavedServer = {
  id: string; name: string;
  endpoints: string[];               // tried in order, e.g. ["http://192.168.1.10:7878", "https://tessera.example.com"]
  headers: Record<string, string>;   // sent with every request
  token: string;                     // always "" in the UI (kept on the Rust side)
  serverKey: string;                 // always "" in the UI (pinned on the Rust side)
  fingerprint?: string;              // e.g. "3f9a 1c2b 77e0 5d41 a0c9" (display only)
  deviceName: string;
  routeRev?: number;                 // times the server changed endpoints/headers; round-trip it as is:
                                     // a servers_save carrying an older count keeps the shell's addresses
};
type ClientConfig = { servers: SavedServer[]; active: string | null };
type ConnectionStatus = {
  state: "disconnected" | "connecting" | "connected" | "offline";
  serverId: string | null;
  endpoint: string | null;           // which endpoint is in use
  error: string | null;
  encrypted: boolean;                // end-to-end encrypted to the pinned key
  signedOut?: boolean;               // the server itself (never a proxy) said it doesn't know this device:
                                     // the page empties itself and forgets the server
};
```
```ts
type NotificationSettings = {
  enabled: boolean;                  // default true (the OS is only asked on first need)
  approvals: boolean; finished: boolean; subagents: boolean; jobs: boolean; errors: boolean;
  previews: boolean;                 // default false: no message or tool text
  keepAlive: "while_busy" | "always" | "off";   // Android; default "while_busy"
};
type NotificationsState = NotificationSettings & {
  permission: "granted" | "denied" | "prompt";
  batteryOptimized: boolean | null;  // Android only
  keepAliveAvailable: boolean;       // true on Android
};
```

**Notifications** are decided on the Rust side from the connection's events
and only posted while the app isn't in front (window focus on desktop, the
activity's pause/resume on Android): an approval is needed, a turn of 20 s
or more finished (after 2 s without a restart), subagents reported back, a
scheduled job finished or failed, an error. At most one per session every
10 s (a newer one replaces it). Text is generic unless `previews` is on;
private chats only ever show "Private chat"; on Android the lock screen gets
a generic public version. Session ids are checked (`[A-Za-z0-9_-]{1,64}`)
before they reach a notification or `tessera://open-session`, and Android
taps carry an HMAC-signed id in an immutable PendingIntent. On Android a
`remoteMessaging` foreground service keeps the connection while work runs
(and 2 minutes after), a message of the person waits to go out or a file is
being saved, at most five minutes after the app was put away, or never
(`keepAlive`). Its notification says what is so: connected, the server can't be
reached, a message isn't sent yet, or a file is being saved (never its name).
When the time is up with a message still waiting or a file half saved, "Message
not sent yet" or "Not saved to Downloads yet" stays behind, silently, until the
app is opened. Settings live in
`notifications.json` next to `servers.json` (0600).

`servers_save` can't change tokens or pinned keys: they are always taken from
the stored copy. For a server without a pinned key (paired before encryption)
changing its endpoints also drops the token, since it would otherwise be sent
to the new address.

The app's CSP allows no remote content (`img-src 'self' data: blob:`,
`connect-src` IPC only). The main window can't be navigated away from the app:
http(s) links open in the system browser (the opener capability is scoped to
`http`, `https` and `mailto`), anything else is refused. `servers.json` is
written owner-only (0600, directory 0700). On Android, backups and device
transfers are off (`allowBackup="false"` plus `data_extraction_rules.xml`), so
device tokens never leave the phone.

**Reconnecting.** The client probes every endpoint at once and takes the
first that answers; a more preferred one (listed earlier, e.g. the LAN
address) still wins if it answers within 400 ms. It pings every 15 s and
treats 40 s of silence as a dead link. When the app resumes (the Tauri
`Resumed` event or `app_resumed`), a link that has been silent for over
20 s is replaced at once, since the app was suspended. Otherwise it is pinged
and must answer within 2.5 s. A client waiting to retry reconnects
immediately instead of finishing its backoff.

**Running on this computer.** `local_server_start` only ever hands a token to
a loopback address. The token comes from `tessera device-token`, which reads
the local store directly: no pairing code, and nothing crosses the network.

In a plain browser (web UI served by `tessera serve`) the UI uses a direct
WebSocket to `/api/ws?token=…` on the same origin and stores the token in
`localStorage`. That is not end-to-end encrypted, so by default it only works
on the server itself. A browser can't be protected from the proxy that serves
it its code anyway: use the app when connecting over the network.

## Steering, queueing and goals

`send` starts a turn when idle. While working, `auto` (also the default
if omitted) and `follow_up` wait until the turn ends. `steer` is read within
seconds and stops nothing that runs. If the top-level turn is already
cancelled, a new `steer` starts the next turn, in the order sent.
Undelivered steers on a failed turn become follow-ups in order. The engine batches updates
and marks them as new user messages. An update during the final answer can
add another step. Rooms run one round at a time, and compaction has no step
to steer. New clients send `steer` explicitly so older servers also steer
without stopping.

A steer is the user's current direction, and the model is told so: the note
before it (`[Mid-turn update] …`) says to follow it over the plan and the task
ledger unless it says otherwise, and to reply first: the answer if the user asks
something, else one line that it has it. A client shows those first words right
under the message, while the work goes on and after its turn has folded.
A reply the message cut short is saved with `stop: "tool_use"`: the turn goes
on after it.
The note covers the user's own rows only: a helper's report, a wake or a goal
note delivered in the same step comes before it, each saying what it is.
What the agent is doing makes way for it:

- A thought ends for it after 1.5 s (it may end by itself first, and a second
  message may join): the model is asked again, with the message. What it
  already writes for the user to see, or as a call, is finished first. What it
  had said stays in the chat, before the message.
- In a Claude Code chat it is written to the CLI within a second, also beside a
  running tool, and enters the transcript then. In place of a thought it is
  sent with `"priority": "now"` (a CLI that knows it, 2.1.354 for one, goes on
  with the message at once); between its steps the CLI takes it up by itself.
  After a settings change that renews what the CLI is told it opens the next
  run instead, right after this turn. Such a message stands between a tool
  call and its result in the history; the view built for a model puts it after
  that result.
- A `job` `wait` ends within half a second of it; the job goes on.
- A foreground `bash` or `machines` command gets 1.5 s to end by itself and
  then continues as a background job, as it does after its `timeout` (a Stop
  in those 1.5 s stops it). The tool result says the user sent a message.
  Claude Code's own commands and subagents go on in its background the same
  way (`background_tasks`, by the call's ID).
- Helpers and bots the agent waits for (`agent` with `wait`, `message_bot` with
  `wait`) work on, and what they find arrives as a message.
- A question the agent asked the user closes: the message is the answer. None
  is asked while a message is unread.
- An approval of the chat's own call closes too, as a refusal and never as an
  allow (`approval_resolved` says `deny`); one of a helper's stays open. Only
  what is sent after it opened closes it: one that opens over an unread message
  stays, and the message is read with what comes of the call, or at once when
  the user has it read now (`interrupt_queued`).
- Every wait of the same reply ends for it, and the calls after the one that
  ended are not run: their results are errors with `details.not_run`, so the
  model answers first. What it was asked for still stands: it is told to make
  the call again unless the message says otherwise.
- A helper reads a message sent to it at its next step.
- This holds in a person's own chats, forks included, and in a bot's hand-off
  chats, for a person's message only (another bot's never ends a wait); not
  in rooms, helpers or internal chats.

`SessionInfo.unread` (optional; absent from older servers) lists the `seq`s of
the user's messages Claude Code was given and has not taken up yet: sent, not
read. In every other chat a steer is in `queued` until the model gets it.

`SessionInfo.waited_ms` (optional; absent from older servers and when it is 0)
is how long the running turn has waited for its person so far: for the answer to
an approval or a question, also while the server restarted. A clock that shows
how long the turn works leaves it out. The next result of a call says how much
of it came before it, in `details.waited_ms`: a finished turn's time leaves that
out.

`abort`, `abort_turn` and `abort_all` (the chat's own Stop) end what the agent
is doing, never what the user said to it meanwhile. Their waiting steers, then
anything being sent now, start the next turn at once in that order, the chat
staying `running`; a steer Claude Code was sent and had not taken up is dropped
from its queue with the stop and given to the next turn as the message to
answer. Follow-ups stay queued. One Stop starts one such turn: a Stop of that
turn stops, and so does a second Stop before the stopped turn has ended
(everything stays queued). A command the user's message moved to the
background in this turn is ended by the chat's Stop as if it were still in
the foreground; a job started in the background on purpose is ended only by
`abort_all`. A Stop of the whole computer (the Stop bar, `tessera node stop`)
and a failed turn still leave everything queued for the user.

`interrupt` in a person's chat is a steer that also ends what the model is
writing right now, not only a thought ("Read now"). What it had written stays;
the turn, its commands, its helpers with their approvals, and scheduled wakes go
on. Where nobody speaks to a working agent (a room, a scheduled run) it stops
the running turn once the message is saved and starts the next one with it,
unless that would close an unanswered approval or stop work that can't be
separated: then it is steered. `server_info.reads_now: true` says that the
server works this way; without it `interrupt` and `interrupt_queued` stop the
turn in every chat, so clients offer Read now only with it.

`edit_queued { session_id, index, text, attachments? }` replaces what the
user typed in a queued message. Omitting `attachments` keeps every
attachment, as on older apps. With an attachment edit, pass
`{ id, revision, keep, add }`. Get these slots and the current text with
`get_queued_attachments { session_id, id }`, which returns
`{ revision, text, files: [{ name, size, image? }] }`. `keep` lists the
zero-based slots to keep, in order. Omitted slots are removed from the
message, not deleted from the server's upload history. `add` is a list of
`Attachment` values as in `send`. The attachment edit uses the item ID, not
the index, and is refused if the item changed or began sending. Text may
be empty if the message still has an attachment.

`move_queued { session_id, id, before? }` puts a queued message before another
one that waits for the same moment (both updates, or both follow-ups), without
`before` behind all of them, and changes nothing else. A message that left
meanwhile returns `not_found` and moves nothing. `server_info.moves_queued: true`
says that the server knows it.

`steer_queued { session_id, index, id? }` moves a follow-up to the next
step or starts it if idle. During a busy channel round or a bot handoff it
leaves the card in place.
`interrupt_queued { session_id, index, id? }` delivers the selected message as
`interrupt`: read now. Asking again for the same one only closes an approval
that opened since. A message Claude Code was given is out of the queue: until it
takes it up (`unread`), `id` is the `client_id` it was sent with.
`dequeue { session_id, index, id? }` withdraws one. The `queued` field and
`queue_changed` carry `QueuedMessage { text, steer, interrupt?, attachments,
client_id?, edit_id? }` with updates before follow-ups. Send `edit_id` as `id`
when available. The server uses `index` only when `id` is absent. Any other id
that is not in the queue returns `not_found` without touching another message.
Older servers can omit `edit_id`. `interrupt: true` marks a message to be read
now, before delivery. Delivered messages leave the queue. The chat's Stop retains
follow-ups for explicit re-admission; steers start the next turn (see above).

`abort { session_id }` always stops the whole chat, including its helpers,
bot handoffs and background shell jobs. `abort_all { session_id }` is an
explicit name for the same action. When `server_info.scoped_stop` is true,
clients can send `abort_turn { session_id }` to stop only the turn. When a
turn cannot stop without ending shared work, such as a synchronous helper or
known Claude Code background work in the same process, `abort_turn` alone
returns `busy` with `reason: "stop_all_required"` and a message describing
what else would end. Clients can then offer `abort_all` as a confirmed action.
Stopping the turn still clears the chat's scheduled wake-ups and closes a parked
Claude Code process with no known coupled work. Without `scoped_stop`, send
only `abort`. `set_goal`
stores the goal in the task ledger (kept verbatim through compaction) and
tells the agent. With `start` (apps since 0.3.0) it is a message of
the person's in every respect: a user entry without an author, its text
`[The user set the goal for this session]` and the goal on the lines after it,
which starts a turn in a chat at rest, waits in `queued` at work, and takes a
`client_id` as `send` does, so one sent twice counts once. Taken out of the
queue before it was read, it is no goal either. Without `start` it is only
noted: at once when idle (a user entry with author `goal`), otherwise at the
next step. An empty goal ends it and never starts anything. A different goal replacing one whose plan is all
settled (done or skipped; with no plan, every check met) first moves that
plan, its `done_criteria` with their checks and its `open_questions` to the
ledger's archive (`archived`, recall artifacts), so they never count as the
new goal's progress; unfinished work stays for the agent to adjust.
`TaskLedger.updated_at` (ms, optional; absent or 0 from older servers) is
when the ledger last changed: `task` saves, Claude Code task-list changes and
goal changes. It is not part of the work-state version the agent sees. Clients
use it for "updated … ago" and to let a finished goal step aside once a newer
message started a turn.

Harness notes are user entries with author `harness` (clients may show them
as system messages): budget warnings and the `[Harness restarted]` recovery
note. Completion checks and acknowledgements are internal protocol: the
native check uses a `[Completion check]` user entry; Claude Code receives
it through Stop `additionalContext`. A text-only acknowledgement is stored
with assistant `author: "harness:completion"`. The check is never sent in
snapshots or `entry_added`; it still consumes a sequence number, so gaps are
normal. Of the acknowledgement a client gets that it is there, not what it
says: an assistant entry with that author, its `stop` and an empty `content`.
Draw nothing for it. It says that the agent's run ended here, after steps that
otherwise look like work going on, so the next message starts a turn of its
own. Older servers send nothing of it. Streaming holds
acknowledgement-shaped prefixes until they become real content. Clients also recognize the marker and a narrow legacy
fallback (bare ✓/✔/✅, or Done/Checked/OK with a mark), never a substantive
answer such as “✓ Tests passed”. Reports, previews, notifications, recall
and checkpoint summaries omit protocol too.

Ordinarily there is at most one check per turn. An acknowledged unchanged
open-state digest skips another check, but an own-helper result or restart
interruption of the chat/its child invalidates that acknowledgement. A value-free
persisted outstanding-Claude-dependency marker also expires an idle parent's mark
on restart when its background Bash has no child session. Unaffected idle chats
keep theirs. A tracked Claude task completion renews the next main Stop check;
an own native helper report does so only after exact main-chat UUID/content/FIFO
input acceptance, not saved/enqueued input. Duplicate source reports, invalid
acceptance echoes and duplicate/unknown notifications cannot renew it. Unaccepted
input still forces full ledger redelivery without advancing the confirmed resume
boundary. Only explicitly blocked plan items are exempt as waiting:
unchecked/unmet criteria are independent, and merely having a running helper does
not block other in-progress work. Rewinding also clears the saved digest.
No extra UI row or setting: the task ledger shows actual state changes.
`TaskLedger.criteria` holds a `CriterionState { status:
unchecked|met|unmet|unverifiable, evidence }` per `done_criteria` item (same
index), set by the agent's `task` `verify`.

The task tool accepts replacement `decisions`, `artifacts`, `notes` lists and
`remove: {decisions|artifacts|notes: [1-based indexes]}`; both archive removed
items. `[Environment update]` (author `harness`) appends current date/model
facts only on change, rather than editing the frozen prompt; Claude Code's
resumed input carries the same facts. Like every note between Tessera and the
model (`[Mid-turn update]`, `[Completion check]`), it stays in the history and
is never sent to a client. Environment shown-state is invalidated
on rewind so a removed note cannot leave a stale model/date.

Before a restart a client may ask for `wind_down { hold_secs, job? }` →
`WindDown { on, running: [{ session_id, title, secs }], standing_by, ends? }`. For
`hold_secs` seconds (at most 3600) nothing new starts: no step of a model, no
tool that changes something, no helper, no schedule. What runs finishes, and
an answer that is being written is written to its end. `running` lists who
still works, longest first, by title only (never what they run; a private
chat is "Private chat"). Empty means the server can be restarted. Ask again to
renew; the end of the time lets everything go on, so a client that is gone
leaves nothing held. A message sent meanwhile is read then, before what was held
back: a call that would have started is not made (an error with
`details.not_run`), so the model answers first. `standing_by` counts background commands without work in
hand: no output and almost no processor time for 20 seconds where the command
listens on a port (a dev server), else for two minutes (an upload can be
silent; five where only its output can be seen). They are not waited for;
`ends` names their chats like `running`. `job` says who asks: the caller's
`TESSERA_JOB` environment variable when an agent runs the command itself, else
a name of its own (the command line's is `terminal-<pid>`). Everybody who asks
has a hold of their own, and nothing new starts until the last one is over; a
chat whose agent asks is not held or waited for. `hold_secs: 0` ends the own
hold, or without `job` all of them. A held chat says so in
`SessionInfo.waiting`. The command line has it as `tessera service wind-down
[--timeout 15m] [--cancel]`, which ends with `safe to restart` (exit 0), with
what is left when the time is over (3), with 4 for an older server, or with 1
for a server that runs but doesn't answer.

After a restart, sessions that were running are marked `interrupted` with a
notice. The serving process continues some by itself: those a stop on purpose
cut off (an update, `systemctl restart`), and after a crash unattended ones
(kind `job`, and chats in `auto` permission) or, with
`agent.resume_on_restart = "all"`, every one, helpers and channels included.
They start a few at a time, those a client has open first. Others wait for a
message, and so does one whose turn the user had stopped. The agent hears what
became of each open tool call: completed; not started (nothing of it happened:
Tessera does it now, or says it is safe to do); or started with an unknown
result, which Tessera never repeats. One that an earlier restart cut off is
named as that, never as completed. Approval
cards and questions come back under the same ids, and an answer given before
the restart to a call that had not started still counts, once. What the user
writes instead closes them, as it does one asked now. Commands that ran in the
background are named as ended; one that still waited for a processor keeps its
place in line and starts by itself.

## Models, fallbacks and cost

Wherever a request takes a `ModelRef` (`create_session`, `update_session`,
`save_bot`, `save_job`, `set_default_model`) it may be a role, written
`@fast` (on the wire: `{"provider": "@", "model": "fast"}`). Sessions store
the concrete model the role named when they started; bots and jobs keep the
role. A bot's own sessions (`bot_id` set: its chats, hand-off DMs and duty
runs, not rooms or helpers) take the bot's current model and thinking level
(roles resolved; a bot without a model: the configured default) when a turn
starts, never mid-turn, unless a person picked one for that session: a
`model` in `create_session` or `update_session` other than the bot's own
(the bot's own model makes the session follow again), a `thinking` other
than the bot's, a duty's own model or thinking. The switch is an ordinary
`session_updated` plus an info notice ("Now using …, as set for …"); a
model known to be unusable (provider removed or signed out, gone from the
provider's list, unknown role) keeps the session's model with one warning
notice. Sessions stored before this follow their bot, except duty runs. When a model still fails after retries and `[models.fallback]` names a
chain, the next model answers, a warning notice says so, and that turn's
assistant entries carry the fallback's `model`. `Usage.cost_usd` (optional)
is the estimated US-dollar cost billed for an entry, and for a session in
`SessionInfo.usage`: present only when the model is paid per token (an API
key, or a local model the user priced) and its price is known; requests
through a subscription (ChatGPT sign-in, Claude Code) have none. What they
would cost at API prices is in the usage stats (`api_cost_usd`).

Roles: `get_model_roles` → `ModelRoles { roles: [ModelRole] }`, with
`ModelRole { name, label, description, value?, resolved?, builtin }`.
Tessera's own roles come first: `default` (new chats), `utility` (titles,
summaries, page extracts; also called `fast`) and `memory` (the background
review that saves memories and skills; unset, it uses `@utility`, then the
chat's own model). The user's `[models]` roles follow. `value` is what the
role is set to (`provider/model` or `@other-role`); `resolved` is the model
it names now, fallbacks included (absent when it falls back to each chat's
own model). `set_model_role { role, model? }` sets a role, or clears it when
`model` is absent or empty, saves `config.toml` and returns `ModelRoles`
(`fast` sets `utility`; unknown providers and cycles are refused).

Fast mode: `ModelInfo.fast` says a model offers priority processing: by
default models of `openai_responses` and `openai_codex` providers
(`fast = true/false` on a `[[provider.models]]` entry overrides it).
`update_session { fast }` turns it on for a session (`SessionInfo.fast`;
subagents inherit it). Requests then carry `service_tier: "priority"`, and on
the ChatGPT backend also `x-codex-routing-hint: model=<model>;tier=priority`.
Other models ignore it. It uses more of the plan's credits or costs more per
token; `cost_usd` and `api_cost_usd` are still estimated at standard prices.

Daybreak Blue: `set_session_daybreak { session_id, enabled }` returns
`SessionInfo`. Its optional `daybreak` field defaults to false and is persisted
with the chat. Enabling requires current credential-scoped OpenAI discovery for
the chat's model. `ModelInfo.cyber_access_programs` is an optional array of known
selections from OpenAI's caller-specific `available_access_programs.cyber`
catalog metadata. Missing or empty means unknown or unavailable, never eligible.
The UI offers Blue only when both `standard` and `daybreak_blue` are listed and
the provider is authenticated. Red alone does not enable the Blue choice.

Native OpenAI Responses and ChatGPT Codex requests keep the selected model and
send `access_programs: { cyber: "daybreak_blue" }` on, or `standard` off when
advertised. Unknown catalogs preserve the existing request shape, matching
Codex. Opted-in requests recheck discovery and fail closed if support cannot be
confirmed. No request fields named `daybreakEnabled` or `cyberAccessProgram`
are forwarded to Responses. No Daybreak-specific header is added. The program
still requires OpenAI approval and server enforcement. Daybreak turns do not
automatically fall back to another account, model or provider on errors. If a
saved opt-in loses confirmed access, the Daybreak toggle stays hidden while a
separate **Use standard safeguards** action can clear the preference without
retrying any stopped request.

Only the exact official OpenAI Responses and ChatGPT Codex endpoints support
this feature. API-key program discovery follows the official Codex client by
querying the ChatGPT Codex model catalog with the API key and any documented
OpenAI project/organization routing headers. Arbitrary custom provider headers
are not forwarded to that other origin. Program evidence is scoped to the active
credentials and project configuration in memory and is not restored from saved
model lists.
Changing to an unsupported model clears the chat preference. Native helpers
inherit their parent's preference, but internal utility jobs start off.

Small model mode: `ModelInfo.small_mode` (`SmallMode`: `auto` | `on` |
`off`; absent = `auto`) is the user's setting for a model, and
`ModelInfo.small` (absent = false) whether new chats on it start in small
model mode now (`auto` worked out: on for models on the user's own computer or
network unless known to be large, for known small models, and for a model that
failed the one-time tool check; never for Claude Code). In it a chat gets a
short prompt, the core tools with flat `edit`/`task` arguments, worked
examples as its first messages and stricter loop limits; the agent turns the
other tools on with `docs` topic `tools` (see `docs/SMALL_MODELS.md`).
`set_model_small { provider, model, mode }` → null saves it as
`[tuning."provider/model"] small` (`auto` removes it) and broadcasts
`providers_changed`; chats already open keep their mode until their next
context checkpoint. A model that failed the tool check gets a `Warning`
notice in the chat that ran it.

Room and reply per model: `ModelInfo.room` (`ModelRoom`; absent for Claude
Code and on older servers) says how much of the window a chat on it uses
(`tokens`), what that is without a choice (`automatic`) and the user's choice
(`set`; 0 = all of the window). `room.reply` (`ReplyRoom`: `automatic`, `set`)
is the longest reply, only for models on the user's own servers.
`set_model_room { provider, model, tokens? }` and `set_model_reply { provider,
model, tokens? }` → null save them as `[tuning."provider/model"] room` and
`reply` (without `tokens`: automatic again) and broadcast `providers_changed`;
open chats' windows follow at once with `session_updated`. Refused: a room
under 8,192 other than 0, a reply under 1,024 or for a hosted model.

A chat's meter, `SessionInfo.context` (`ContextStats`), belongs to its present
model: `update_session { model }` answers with the new model's `window`,
`tokens` estimated for it (`source` `estimated`) and `compactions` from 0; a
closer estimate may follow. During a turn the new model takes over from the
next step, also from or to Claude Code (there once the running tools have
ended, and not while it has work in the background), and at once where the old
one was only waited for: its limit, an outage, its place in line. `preparing`
(absent = false) is true while a chat
that doesn't fit its new model is being summarised ahead of the next message;
then `source` is `prepared` and `tokens` what that message starts from.
Clients show any `source` other than `reported` as an estimate.

Signing in to ChatGPT (since 0.3.0): `start_sign_in { provider, way, port?, here?,
id? }` → `SignIn { id, provider, state, url?, code?, code_url?, left_ms, why?,
message?, account?, plan?, same_as? }` begins an attempt, one per account: a
newer one silently takes an older one's place. The attempt lives on the server
(and outlives a restart of it); a device asks how it stands with `get_sign_in
{ id }`, also after it was away. No event tells of it, and other devices get
`gone` for its id.

- `way: "browser"`: `url` is OpenAI's page. It leads back to
  `http://127.0.0.1:<port>/auth/callback` on the device it is opened on (`port`
  1455 or 1457, the only two OpenAI knows), where the app listens for as long as
  the attempt lasts and hands on what came back with `answer_sign_in { id,
  answer }` (the whole address, or what stands behind its `?`; that is also what
  a person can paste). With `here: true` the browser runs on the server's own
  computer and the server listens; when both ports are taken it answers with a
  code instead. An answer whose `state` isn't this attempt's is refused and
  changes nothing.
- `way: "code"`: `code` is typed in at `code_url` on any device, the server asks
  OpenAI about it. With `id` the code is added to that attempt (or takes the
  place of a code that ran out): whichever way comes first counts.

`state` is `waiting`, `finishing`, `signed_in` (`account`, `plan`, `same_as`),
`failed` (`why`: `expired`, `cancelled`, `no_access`, `no_plan`, `no_codes`, `offline`,
`refused`, `not_saved`; `message` says it in a sentence) or `gone` (cancelled or
not known; `why` `replaced` when a newer attempt took its place).
`cancel_sign_in { id }` ends it. Verifier, codes for tokens and tokens never
leave the server. `start_oauth` stays for older apps: always a code, the end told
by a notice.

Several subscriptions: `add_account { kind, name }` → `ProviderInfo`
adds another ChatGPT (`openai_codex`) or Claude (`claude_code`) account with
the user's `name` (shown as "ChatGPT (Work)" / "Claude (Work)" unless it
names the service; ids `openai-codex-<name>`, `claude-code-<name>`, never
another's; 8 per kind). A ChatGPT account then signs in with `start_sign_in
{ provider: <its id>, … }` like the usual one (its own login and models;
`same_as` when it is the same ChatGPT account as another entry). A Claude
account is signed in by the user through Claude Code itself, in its own
configuration folder (Claude Code's documented `CLAUDE_CONFIG_DIR`, a folder
per account next to Tessera's data, `<data dir>-claude/<id>`, made empty and
private by Tessera, which never reads or writes in it); `claude_code_status
{ refresh?, provider? }` → `ClaudeCodeInfo` for that account, with `provider`
and `sign_in` (the command to run on the server, e.g. `CLAUDE_CONFIG_DIR='…'
claude auth login`); `start_oauth` for a Claude account answers with that hint as an
error. Turns, titles and usage of a Claude account run `claude` with its
folder; its conversations and model list are its own (`Link.provider`).
`rename_provider { id, name }` → `ProviderInfo` renames any provider (a
subscription's name says which service it is). A chat uses an account by its
model (`provider/model`); usage, `subscriptions` and plan limits are per
account. `get_accounts` / `set_accounts { continue_on_next }` →
`AccountSettings { continue_on_next }` (`[accounts]` in config.toml, off by
default): a chat whose account answers that its usage limit is reached moves
for good to the same model on the next account of that kind (in the user's
order) that is signed in to its plan (not a Claude account on an API key),
offers that model and hasn't reported its own limit reached, with a warning
notice. Older servers don't know these requests.

Model inventory refresh: every model picker has `Refresh models` and
checks on open when its shared client check is over 15 minutes old. Settings >
Models shows the same action without opening Advanced. `list_providers { refresh:
true }` refreshes connected accounts; concurrent callers share a per-account
catalog request, with a 60-second cloud cooldown (including failures). Daybreak
checks reuse catalogs for 15 minutes instead of downloading on every model call.
New credentials or changed provider settings invalidate that scope. The server
also revisits inventories older than three hours on a 15-minute timer, and when
a provider is saved or signed in. Plain `list_providers` does not refresh healthy
catalogs. Successful empty lists clear removed discovered models, while failures
retain the last list. Explicit user model entries stay. Codex's default fallback
is not merged into a successfully discovered catalog.

Discovery uses the Codex account catalog, paginated Anthropic `/v1/models`, and
OpenAI/OpenRouter/OpenAI-compatible `/models`. On a positively identified local
llama.cpp router, when every listed instance is explicitly unloaded, it also
calls untargeted `/models?reload=1` to reread presets, then lists again. If any
model is active or its state is unknown, the reload is skipped because changed
presets can stop active models. The router must be idle or reloaded by its owner
to discover new preset definitions in that case. No completion/inference or
model load is used. llama.cpp
props retain the fresh loaded-model check plus `autoload=false` described below.

Local model servers that are off: `ProviderInfo.offline` (optional, absent
when false) marks an OpenAI-compatible server on this computer or the local
network (llama.cpp, Ollama, LM Studio…) that didn't answer the last time it
was asked (connection refused, no route, no answer within the time). Its
`models` are the ones it listed last (kept across restarts in
`model-lists.json`); clients show them marked "Offline — <host:port> isn't
answering" and don't offer them for a chat. The mark is set by model
discovery and by a turn that can't reach the server (its error then reads
`<name> isn't answering at <host:port>`, and the turn fails with "— start it,
or pick another model for this chat"), and cleared by any answer.
`list_providers { refresh: false }` while a server is offline makes the server
ask it again in the background (at most every 10 s); while clients are
connected it also asks every minute. When one answers, `providers_changed`
follows.

Context window of local models: for a model on a server of the
user's own, `ModelInfo.context_window` is what the server runs it with, not
what it was trained for. llama.cpp: `/props` of a model already loaded (never
of one that isn't; a router would load it), else the router's `--ctx-size`.
Ollama: `/api/ps` (`context_length` of loaded models) and `/api/show` (a
model's own `num_ctx`). LM Studio: `/api/v1/models` (`loaded_instances`) or
`/api/v0/models` (`loaded_context_length`). Nothing here loads a model; hosted
APIs are not asked. A model that isn't loaded and has no `num_ctx` of its own
keeps Tessera's usual figure and gets no warning: Ollama's start-up value
depends on the computer's video memory and on `OLLAMA_CONTEXT_LENGTH`, which no
API shows, so it is not guessed. The figure is read again after a reply (at most
once a minute per model, beside the turn; `providers_changed` follows a
change), and what was read stays when the model is unloaded.
`ModelInfo.context_warning` (optional, absent when there is nothing to say) is
set when the window the server says is under 16,384 tokens: plain words that say
what the server runs and how to raise it in that server.
Not set when the user gave the model a `context_window` in `config.toml`. A
chat with such a model also gets one `Warning` notice with the same text
after its first answer.

Router safety: before every targeted llama.cpp `GET /props` Tessera refreshes
`/models` and requires that exact model to be loaded (explicit router states
must say `loaded`). The request also sets `autoload=false` to prevent a load
if status changes after the check. Primary-source proof, pinned at llama.cpp
[`8bb3cf0d216a5ae48360179f2931daf284be4d01`](https://github.com/ggml-org/llama.cpp/blob/8bb3cf0d216a5ae48360179f2931daf284be4d01/tools/server/server-models.cpp#L1923-L2034):
`get_router_props`, lines1995–2019, delegates model-targeted props to
`proxy_get`; lines1942–1948 parse the query's `autoload`, and1935–1937 reject
not-running models when false; lines2022–2033 call `ensure_model_ready` only
when true. `proxy_request` itself (1607–1614) rejects a model no longer running.
The [README lines1980–1986](https://github.com/ggml-org/llama.cpp/blob/8bb3cf0d216a5ae48360179f2931daf284be4d01/tools/server/README.md#L1980-L1986)
also defines per-request `autoload=false`. No real router was used to qualify
this: only primary-source inspection and a mock unloading A after its reply.

Provider HTTP traffic never follows redirects automatically, including discovery,
model lists, `/props`, context-window reads and completions. A redirect is refused
with its HTTP status and a request to set the provider's final address. Optional
reads log that error and keep the window unknown. Redirect URLs are not shown
because they may contain credentials.

Retrying a failing model server: a chat the user watches retries
`Transient`/`RateLimited` failures after 2, 4, 8, 16, 32 s (hosted APIs: 5
tries; a server on the user's network: 10, none paused longer than 60 s; with
a fallback model: 2); the running line says so (`SessionInfo.waiting`). Work nobody
watches keeps trying for 30 minutes with jittered pauses of 1–2 minutes: scheduled
jobs, helpers (within their own budget: a helper is stopped at its hard
deadline, 3 minutes after its time budget), bots' work and bot-to-bot
conversations, harness helpers, chats in YOLO mode, and chats whose user
wrote at least 15 minutes ago. User-driven rooms (`Channel` without `bot_id`)
are always watched, even in YOLO mode or after 15 minutes, so one failing
member does not hold the others up. Bot-to-bot channels stay unattended. A `Retry-After`
(seconds or a date, at most 10 minutes) is a floor; one longer than the patience
that is left ends it at once. The running line shows the wait, the user's
devices get one notification after five minutes (chats only; jobs and helpers
have none, as for other long work), and an `Error` notice ("kept trying for 30
min") follows if the server never answers. A
server on the user's own network that answers the same HTTP error (other than
503, 529 or 429, or a response reporting loading progress or overload) five times
in a row ends it too. Loading failures (such as "error loading model: out of
memory"), not just "model is loading", count towards that guard. A queued
message wakes one retry even if it arrived before the error response/pause;
Stop ends a wait at once.

Exception for explicit subscription-plan resets: only a 429 body with
`type: usage_limit_reached` and a reset timestamp/duration can use the separate
long wait (over 2 minutes through 6 hours, at most 3 waits, each reset plus 5 seconds). A
plain 429/Retry-After header, even 600/3600 seconds, uses the common patience
budget above and never claims a plan reset. Plan-reset pauses also wake on a
new queued message and cancel on Stop; helper hard deadlines still apply.

## Images

Models with `vision` get images: attachments, the `read` tool on image files,
board snapshots and image boards. On the OpenAI Responses API and the ChatGPT
backend they are sent as `input_image` data URLs (as the Codex CLI does), and
a ChatGPT model's vision follows its `input_modalities` in the model list
(images unless it says otherwise).

## Usage stats

The server records every model response: chat turns, subagents, the memory
review, titles, compaction summaries, scheduled jobs and helper calls such as
page extracts, with its time, session, model, kind and tokens (and estimated
cost when the price is known). Private chats are never recorded. Rows are kept
when their chat is deleted. On first start with this table, usage already
stored in chats is counted once (titles and summaries weren't stored, so only
turns).

`get_usage { from?, to?, utc_offsets?, days_from? }` (unix ms; default the last
30 days up to now; `utc_offsets: [UtcOffset { since, minutes }]` is the asking
device's time zone over the period, its offset from UTC in minutes east from
each instant on, oldest first, the first also standing for everything before
it: at most 400, ±18 h, in order, else `bad_request`; `days_from`
(`YYYY-MM-DD`) leaves the days before it out of `by_day`, nothing else: the
device has them) →
`UsageReport { from, to, total, by_model, by_kind, by_day, by_hour?,
by_model_tier?, unpriced, subscriptions, first? }`:
- `UsageTotals { requests, input, output, cache_read, cache_write, cost_usd?,
  api_cost_usd?, cost_fast_price_fallback?, api_fast_price_fallback? }`:
  `cost_usd` is the billed-per-token estimate (API keys, and
  local models the user priced), `api_cost_usd` what the same requests cost
  or would have cost at pay-per-token API prices, subscriptions included.
  Each sums the requests whose price is known and is absent when none is.
  A `*_fast_price_fallback: true` flag means the corresponding cost
  includes some fast usage estimated at the standard rate;
- `by_model: [ModelUsage { provider, model, totals, billing?, price?,
  price_source? }]`, largest first. `billing` is `api` (per token),
  `subscription` (a flat-fee plan: `openai-codex`, `claude-code`, or any
  provider given a plan) or `local` (an OpenAI-compatible server on this
  machine or network, or one without a key); absent when the provider was
  removed. `price` is `Price { input, output, cache_read?, cache_write? }`
  in US dollars per million tokens (cache prices default to the input
  price) and `price_source` is `custom` (set by the user), `builtin` or
  `catalog`. `by_model` includes all speeds in one row per model and
  carries its standard price when known;
- `by_model_tier?: [ModelUsage]`: the same report split into standard and
  fast rows, with the fast row right after the standard row if both exist.
  The fast row has `fast: true` and the applicable price. If some fast
  usage fell back to standard pricing, the fast row has
  `fast_price_fallback: true`. Absent when no fast requests are recorded or
  on older servers. Use this list **instead of** `by_model` for tier rows,
  not in addition to it; `total`, `by_kind`, `by_day` and plan comparisons
  already include fast usage at the applicable rate;
- `by_kind: [KindUsage { kind, totals }]`, `kind` one of `chat`, `subagent`,
  `memory`, `title`, `compaction`, `job`, `other`;
- `by_day: [DayUsage { day: "YYYY-MM-DD", totals, models }]`, oldest first,
  only days with usage (`models` carry `billing` only). Days are the asking
  device's (by `utc_offsets`, summer time included), else the server's own
  time zone (older apps don't send theirs);
- `by_hour?: [DayUsage]`: the same by hour (`day` is `"YYYY-MM-DD HH"`),
  only for a period of one day. Absent for longer ones and on older servers;
- `first?`: when the first request of all was recorded (unix ms), whatever the
  period; absent when there is none and on older servers. A device that wants
  the whole history asks for it in parts, the newest first, back to here: one
  answer about a busy year is hundreds of kB, and on a slow line everything
  else would wait behind it. For a long time it shows it then asks with
  `days_from` and has only the totals sent;
- `unpriced`: `provider/model` of hosted models used in the period whose
  price is unknown (their requests count in no cost). Local servers are
  never listed: they cost nothing unless the user sets a price;
- `subscriptions: [SubscriptionInfo { provider, label, plan?, monthly_usd?,
  period_usd?, requests, api_cost_usd?, api_fast_price_fallback?, limits, credits?, plan_note?, plan_changes? }]`: providers billed by plan that
  are signed in (Claude Code: it reports a sign-in), used in the period,
  have a plan set, or reported limits that haven't reset yet. `period_usd` is the monthly fee prorated over the period (months
  of 30.44 days); `api_cost_usd` is what the period's requests through it
  would have cost at API prices, so `api_cost_usd - period_usd` is what the
  plan saved. `api_fast_price_fallback` has the same meaning as in `UsageTotals`.
  `limits` (absent from older servers) are the plan's usage
  limits as the provider last reported them with a reply or a passive ChatGPT
  account usage check. `PlanLimit { window, label, used_percent?, status?,
  resets_at?, updated_at }`. `window` is `five_hour`, `weekly`, a model's
  own weekly limit (`weekly_opus`, `weekly_sonnet`…), `extra_usage`, or
  `<minutes>m` for other lengths; `label` says it in words ("5-hour limit",
  "Weekly limit, Opus"); `used_percent` is the share used (may pass 100;
  absent when only a status was given); `status` is `ok`, `warning` (close
  to it) or `reached`; `resets_at` and `updated_at` (when it was reported)
  are unix ms. A ChatGPT report replaces the previous set for that account,
  including an explicitly empty set. A Claude Code event with
  `unifiedWindows` replaces the plan's 5-hour and weekly windows (a 5-hour
  window it no longer lists is gone) and keeps a model's own limit until it
  resets; one without names only the limiting window, and changes only that
  one. All windows disappear after their reset time unless re-reported. Missing reset times expire after a week. ChatGPT reports limits in the Codex
  backend's `x-codex-primary-*` and `x-codex-secondary-*` response headers,
  Claude Code in its `rate_limit_event` messages (`unifiedWindows` and the
  window limiting now). They are kept in `plan-limits.json` in the data
  directory.

  `credits?: PlanCredits { status, balance?, updated_at }` reports ChatGPT
  credits for use beyond the plan. Missing means unknown, including on older
  servers. The passive account check reads `credits` and
  `rate_limit_reached_type.type`. Replies supply `x-codex-credits-has-credits`,
  `x-codex-credits-unlimited`, `x-codex-credits-balance` and
  `x-codex-rate-limit-reached-type`. `workspace_owner_credits_depleted` or
  `workspace_member_credits_depleted` means `depleted`, even if the flags
  disagree. Otherwise both flags are required. `unlimited` takes precedence
  over `has_credits` (`available` when true, `unavailable` when false).
  The optional balance is the provider's string, not a dollar or token
  estimate. It never determines availability. `updated_at` is unix ms.
  A new window report replaces credits too. A credits-only update leaves
  windows intact. Credits are saved alongside the windows and expire after
  a week without a report. A reached window with available or unlimited
  credits does not rule the account out for chat. An actual provider
  refusal still applies.

Costs are computed when the report is made, from the recorded tokens and
today's prices, so a price set now applies to past requests too. A model's
price is, in order: `[prices]."provider/model"` (what `set_model_price`
writes), the model's `price` in `[[provider.models]]`, other `[prices]` keys
(model ids or `*` patterns), a provider-reported cost for those tokens,
then a provider's rates, the exact public catalog entry, and finally
Tessera's built-in list (automatic rates apply to hosted models only).
User-set prices apply at both speeds. Otherwise fast requests use the fast
rate when known, or a labelled estimate at the standard rate. For Responses,
only a confirmed `service_tier: "priority"` counts as applied fast mode.
A request that asked for priority without confirmation uses standard accounting.
Rows from before speed was recorded are standard. Claude Code reports
per-model totals by turn, not fully costed per-request speed. Tessera uses
the result's confirmed fast state for the main model. Without a user-set rate,
Claude Code's cost estimate is used for the tokens it covers. The estimate
is not a bill or a measure of usage credits. The catalog (`[pricing] catalog`, default on;
models.dev's `api.json`) is a plain download that sends nothing about the
user. Catalog-priced models refresh at most daily, and missing normal or
fast prices are checked at most hourly, with `get_usage` waiting up to
about 4 seconds for those. Rates are kept in `price-catalog.json` for use
offline.

`set_subscription { provider, plan?, monthly_usd? }` → null: the plan a
provider is billed by and its monthly fee in US dollars (0–100000; `plan` at
most 80 characters), saved as `[pricing.subscriptions.<provider>]`. On a
pay-per-token provider it marks it as billed by plan (a "coding plan" used
with an API key); both absent clears a manual plan. `set_model_price { provider, model,
price? }` → null: the user's price for a model (`Price`, every rate 0–100000),
saved as `[prices]."provider/model"`; absent clears it.

Account-backed plans follow sign-in details. ChatGPT reads the whitelisted
`chatgpt_plan_type` claim in memory on sign-in and token refresh (access claim
first, ID-token fallback). `get_usage` also triggers a passive account check,
shared across devices and throttled to one attempt per account per 10 minutes,
including failures. The existing 15-minute background loop performs the same
check. The endpoint is the open-source Codex CLI's read-only
`GET /backend-api/wham/usage` (`plan_type` and `rate_limit`), or its
`/api/codex/usage` path for Codex API backends. This avoids forcing token
rotation just to detect a new plan. A late response from an old sign-in or
endpoint is ignored. Failures and unsupported plans retain the last known plan.

Claude accounts already set up here are checked with the same 10-minute
Usage cooldown and at a Claude turn's start (at most every 15 minutes), never
from the background loop, using only documented
`claude auth status` output. Concurrent Usage requests reserve a single
attempt before starting the CLI. Explicit **Check again** can check immediately
to see a just-finished sign-in. Tessera never reads or writes Claude's
credential/config files. `subscriptionType` and an optional `planTier`
(Claude Code 2.1.3xx, e.g. `max_20x`) or older `rateLimitTier` are
whitelisted, the tier winning over `subscriptionType` (`max` is both Max tiers), including legacy `max_5x`, `max_20x`,
`default_claude_max_5x` and `default_claude_max_20x` identifiers. If rate-limit
stream events include these same public plan fields, they follow the same
mapping. Unknown or missing plans stay manual.

Verified Ultra accounts have no rolling 5-hour limit, but new Ultra accounts
can retain one until verification. Weekly-only reports render only weekly
windows. Neither the Ultra name nor missing/expired windows alone establish
verification, so the UI does not assert that an account has no 5-hour limit.
`plan_note` explains detection or a manual-source limitation. `plan_changes`
is up to 12 plain notes such as "ChatGPT plan changed from Plus to Pro on
2026-03-14" (UTC detection dates, not billing dates). Missing fields default
to no note/history. Signed-out accounts retain their last plan/history, labeled
as not signed in, and are not queried for catalogs.

Standard monthly USD list prices are ChatGPT Free 0, Go 8, Plus 20, Pro 100
(`prolite`), Pro 200 (`pro`), Pro 500 (`promax`), Business 25 per seat,
Enterprise negotiated (no automatic price), Claude Pro 20, Max 100, Ultra 200
and Team 30 per seat. Annual discounts, taxes and negotiated fees are not
inferred. A fee explicitly saved with `set_subscription` is an override, even
if it equals the list price, while the detected plan stays the same; a detected
plan change sets the new plan's list price (none for Enterprise). Plans saved
under older names (ChatGPT "Pro", Claude "Max 20×"/"Max 5×") are the same plan,
not a change. Config tracks `detected_plan?`, `auto_monthly_usd?` and
`plan_changes` per provider account.

A ChatGPT plan change (or password change) makes ChatGPT refuse the current
access token with 401 before it expires. Model lists, replies and the plan
check then renew it once through the refresh token and retry; a detected plan
change relists that account's models. A refresh token the sign-in server
refuses (401 or `invalid_grant`) is removed, so the account reads as signed
out and the apps offer Sign in. Removing the built-in `openai-codex` provider
leaves it signed out rather than gone until the next start.


## Notes

The notes library holds markdown documents the user keeps, written by them or
by an agent (`note` tool). `Note { id, title, content, version, created_at,
updated_at, session_id?, by_user, agent_edit, edit_session?, all_bots, keep_from_agents, archived?, owner_opened_at? }`:
`by_user` means made or subsequently edited by the owner and stays true after later agent edits. `agent_edit` describes the latest change and `edit_session` the chat it was made in (never a private one). `archived` defaults false. Archived notes remain readable, searchable, linked and available as bot knowledge. `owner_opened_at` defaults zero and only owner reads/restores/edits update it, not agent reads.
`NoteInfo` is the note without `agent_edit`/`edit_session`, with a one-line
`preview` (≤ 140 characters) instead of `content`.
- `list_notes` → `[NoteInfo]`, newest first, including Archive. Daily maintenance and listing archive agent notes untouched by the owner for 60 days. `get_note { id }` → `Note`, recording an owner open.
- `search_notes { query }` → `[NoteHit { id, snippet }]`: the notes whose title and text hold all the words, newest first, with the line of the text that has the most of them (marked like a `SearchHit`; none for a title alone). Older servers don't know it: clients then look through titles and previews.
- `set_note_archived { id, archived }` → `Note`. One-tap restore sets the owner-open time. Content, stable ids and links never change.
- `preview_note_tidy` → `{ archive: [NoteInfo], merges: [{ from: NoteInfo, into: NoteInfo }] }`, without applying changes. Only agent notes are eligible. Stale means no owner open for 30 days. Bounded comparisons propose close title and word-set matches conservatively.
- `apply_note_tidy { plan }` → `null`, only after owner confirmation. A changed proposal fails with `conflict` before writing. All note writes commit together. Merge targets keep both texts, become owner notes and keep versions. Original ids/content are archived, never deleted.
- Every agent and bot (also a bot with its own memory) reads every note,
  unless the user keeps it from agents (`keep_from_agents`): such a note is
  listed, read or changed only by the agent of a chat the user brought it
  into (a `[[Title]]` or `[[id]]` link, or a note's id, in a message the
  user sent there: "Ask about this" puts the id in the message box) and by a
  bot that has it as knowledge. `set_note_agents { id, keep_from_agents }` →
  `Note` sets it (the user's choice; no new version; broadcast as
  `note_updated`). Agents can't change it. Notes from before there was this choice are
  readable by every agent. `all_bots` is kept for older apps and is always
  `!keep_from_agents`; their `set_note_bots { id, all_bots }` means
  `set_note_agents { id, keep_from_agents: !all_bots }`. Older servers
  send no `keep_from_agents` (and there `all_bots` meant: bots with
  their own memory may read it too).
- `save_note { id?, title, content, base_version?, session_id?, client_id? }` →
  `Note`: no `id` creates one (`by_user: true`); a `client_id` (what the device
  that began it calls it, ≤ 64 bytes) that already made a note answers with
  that note as it is now, so a new note sent twice is one; with `id`, a `base_version` that is
  no longer current fails with `conflict` (fetch, merge, save again), unless
  the note already has exactly this title and content: then it comes back
  unchanged, with no new version and no event (so a save repeated after its
  answer was lost is harmless). Saves are applied one at a time. An empty
  title becomes the first line. Content is at most 200 KB. `session_id` names
  the chat it came from (never a private chat). `Note.edit_device` is the name
  of the device the user made the last change on.
- `keep_note_text { id, title, content }` → `Note`: the words join the note's
  earlier versions (as the user's), the note itself stays as it is. For words
  that gave way to somebody else's change of the same lines.
- Every client receives `note_updated` for its own saves too, often before
  the save's answer: a client recognises its own versions (the app compares
  what it sent) and merges a change from elsewhere that touches other lines.
- `note_history { id }` → `[NoteVersion]`, newest first, without `content`:
  versions kept from before a change, one whenever the writer switches
  between the user and an agent or from one device to another, and otherwise
  one per 10 minutes of editing
  (at most 50 or 2 MB per note). `NoteVersion { version, title, content,
  updated_at, agent_edit, edit_session? }`. `get_note_version { id, version }`
  → `NoteVersion` with its content (the current version too). Restoring one
  is an ordinary `save_note`.
- `preview_page { html }` → `{ path }`: `/preview/<token>/` serves the HTML
  (≤ 512 KB) like an HTML board's page (no network, `board` CSP, only directly
  on the server's machine) for an hour, the newest 16 only. The browser UI
  frames it `sandbox="allow-scripts"` to preview a note's HTML code; the apps
  serve previews from their own board origin instead (`preview_frame_url`).
- `delete_note { id }` → null; its tiles and kept versions go too.
- Pictures: a note refers to one as `![alt](assets/<name>)` (`alt|240` asks
  for a width). `put_note_asset { mime, data }` (base64; PNG, JPEG, WebP or
  GIF by its bytes, ≤ 8 MB, all of them ≤ 2 GB) → `NoteAsset { name, mime,
  size, width, height }`; `name` is `<16 hex of its SHA-256>.<ext>`, so the
  same picture is kept once. `read_note_asset { name, offset?, len? }` →
  `FileChunk` (≤ 1 MiB a piece). There is no HTTP address for them: they
  come only over the device's own (encrypted) connection. A picture that no
  note's text and no kept version refers to is removed once it is a day old.
- `note_backlinks { id }` → `[NoteInfo]`, newest first: notes whose text has
  `[[its title]]` (any case; `[[title|shown as]]`, `[[title#heading]]`) or
  `[[its id]]`.
- Events: `note_updated { note: NoteInfo }`, `note_removed { id }`.
- Tiles: `MosaicTile.note_id`. A note an agent writes shows in the chat as a
  card (the call's `details.note { id, title, version, action }`); only with
  `show: true` does its tile go right after the chat's tile, as for boards.
- Clients render notes as sanitised markdown, never raw HTML. Agents read
  them as data: hidden characters are removed and instruction-like text is
  labelled (and the user told), as for skills and memory.

## Web search keys

`set_search_key { provider: "brave" | "tavily", key }` stores a search API
key with the provider credentials (empty `key` removes it) and returns
`WebSearchInfo`, whose `keys` lists the providers that have one and whose
`order` lists the ones `search: "auto"` asks, the first one first (absent on
an older server). Keys are write-only and never reach a model.

## Voice

See [VOICE.md](VOICE.md) for the design. `get_voice` / `save_voice { config,
api_key? }` read and change `VoiceConfig`: `engine` is where speech is handled
(`auto`, `device`, `server`, `openai`, `openrouter`, `service`, `off`), `server_model`
(`auto`/`tiny`/`base`) and `server_voice` pick the server's model and voice,
`keep_audio` keeps recordings. Read-only parts: `server` (`VoiceServer`: state
`ready`/`missing`/`installing`/`failed`/`unsupported`, bytes still to download,
progress, `listen`/`speak`/`live`/`stream`, the voices offered), `openai_key`,
`openrouter_key`, `kept` and `kept_bytes`. `openrouter_voice` is a stock ElevenLabs
voice ID, default `sarah`. Omission on `save_voice` keeps the stored ID. An
explicit empty string resets it to `sarah`. Both key fields are read-only booleans and never keys.
`enabled`…`has_key` describe "another transcription service"
(`api_key` is write-only, as before). An older app's `save_voice` (no
`engine`) switches that service on (`service`) or off (back to `auto`).

- `transcribe { audio, mime, engine?, language?, partial?, operation?, session? }` → `Transcript { text,
  engine, refined }`. `refined` is true for nonempty words from a final clip hearing,
  whether the server or a configured service heard them. It is false for partial or
  empty results. `session` (a chat the device can see, else `not_found`) gives final words a vocabulary
  hint from that chat (VOICE.md). With the `service` choice, a service that doesn't answer in time
  falls back to the server's own engine (`engine: "server"` in the reply) when it is installed. WAV is what the server's engine reads. Legacy compressed input is limited to recognized
  WebM, Ogg and MP4 audio containers when FFmpeg is installed. `engine` may only be what the choice allows: the server's
  own engine wherever the server handles speech; `openai`/`service` only when
  chosen (`bad_request` otherwise, nothing sent). `partial: true` asks for the
  words so far: never kept, never sent to a paid service, and `busy` while the
  server's engine works on another recording. Optional `language` is a short
  device-language hint such as `en-US`, used only if no language is saved. It is
  normalized to the primary code, validated and never persisted. This skips
  local Whisper language detection when a device language is available.
- `speak { text ≤ 4,000 chars, engine?, operation?, reply? }` → `SpeechAudio { audio (base64),
  mime: audio/wav | audio/mpeg, ms }`: the server's voice, OpenAI's or
  OpenRouter's when explicitly chosen. OpenRouter uses ElevenLabs v4 Turbo MP3
  and GPT-4o mini transcription. No paid service receives partial transcription.
  `reply` (optional, any short text; the server keeps its first 128 characters)
  names the answer the sentence belongs to, the same for every sentence of one
  answer. The server remembers the voice choice (natural or stand-in) for
  only the current reply on each device. A different reply on that device
  replaces the choice. Returning to an earlier reply after that, or after an
  hour without a sentence, starts a new choice. If the natural voice cannot
  continue, the stand-in takes over for the rest of the reply.
  Without `reply` (older apps) a device's sentences with less than 20 seconds between
  them are one reply.
- Streamed speech: `speak { …, operation, stream: true }` asks the server's own
  voice for the sentence in pieces (`stream` defaults to false; without it the
  reply is exactly as above). The server then sends, only to the connection
  that asked and in order, `speech_piece { operation, seq (from 0), sample_rate,
  format: "pcm16", audio (base64; signed 16-bit mono little-endian, at most half
  a second), pause? }` events while the voice is making the sentence, and ends
  them with the reply `SpeechAudio { audio: "", mime: "audio/pcm", ms, pieces }`
  (`pieces` is how many were sent). `pause` marks a piece that ends in a pause
  between phrases: a clean place for a player to wait. A failed reply, or
  `cancel_voice`, voids the pieces sent so far; the app may ask for the sentence
  again without `stream`. The first piece is sent once the audio in hand covers
  the time the voice still needs (see VOICE.md), so a player may start at once.
  A server that doesn't stream (an older one, a cloud voice) ignores `stream`
  and replies with the whole audio: a reply with a non-empty `audio` is always
  the whole sentence. At most eight pieces wait at the voice for a slow
  connection and at most nine more in that connection's own queue (the next
  piece is sent only once that queue holds eight messages or fewer); a
  connection that takes none for ten seconds, or whose waiting adds up to ten
  seconds more than the audio it was sent (it reads slower than the speech
  plays), gets `provider` for that sentence. That is the device's doing: the
  voice doesn't rest for it.
- `VoiceServer.stream` defaults to false when absent. It means the server has checked its
  live engine and the saved route and language allow it. `stream_languages` lists
  installed, checked primary language codes and defaults to an empty list.
  A saved language takes precedence over a device hint. With neither set the server
  uses English. An unavailable model uses the clip path. A failed live download or
  check does not affect the readiness of ordinary server voice.
- `listen_start { operation, language?, prewarm?, refine? }` → `{ sample_rate: 16000, chunk_ms: 100 }`.
  One live phrase per connection. A different operation replaces the current one.
  Operation ids are 1 to 128 bytes. Two decoders are allowed across the server.
  `prewarm` defaults to false. A device waiting for speech may set it to true.
  A non-prewarm start that would return `busy` asks one waiting or cached
  decoder to stop, never one that has admitted audio for its current phrase.
  The speaker may retry once while the decoder releases its slot. A prewarm
  start cannot displace another decoder. Old servers may ignore `prewarm`.
  `refine` defaults to false. A client that will end the phrase with `refine`
  sets it, so the server opens its final-hearing model while the person
  speaks. Without it nothing is opened ahead, and a `listen_end` with
  `refine` still works: it uses whatever is ready. Old servers ignore it.
- `listen_audio { operation, seq, audio }` → null. Send base64 of little-endian,
  16-bit mono PCM at the agreed rate. No WAV header. Chunks are nonempty and at most
  400 ms. Sequences count from 0 without gaps. The reply acknowledges admission,
  not recognition. A full queue or audio sent too far ahead returns `busy` and
  drops the phrase. Invalid PCM or a sequence gap also drops it. Idle phrases
  expire after five seconds without a chunk. Total audio is at most two minutes.
- `listen_words { operation, text, stable, endpoint? }` goes only to the sending
  connection. It replaces the displayed partial text. The first `stable` UTF-16
  code units are committed. `endpoint: true` means a pause was heard after words.
  It does not end the operation. Updates can be combined if the reader is behind.
- `listen_end { operation, refine?, session? }` → `Transcript { text, engine, refined, live? }`. It flushes
  submitted PCM and uses the same stream for final words. With `refine: true` (default false) the
  server may hear the whole phrase again: the chosen transcription service (`engine: "service"`)
  or its own Parakeet or Whisper (`engine: "server"`) within the time bounds in VOICE.md.
  `refined: true` means `text` came from a separate final hearing, including a configured
  transcription service, even when the words are identical to the live words.
  In that case `live` supplies the completed first hearing, which can differ from the last partial.
  The deadline includes finishing the live stream. If that step times out, the server cancels
  the phrase and returns `provider`. If only the separate hearing finds nothing, fails, times out
  or is not requested, the live words come back with
  `engine: "server"` and `refined: false`. A missing `refined` on older servers defaults to false.
  Never count live words twice to confirm an interruption. A client asking for refinement should wait up to 50 s.
  Old servers ignore both fields. `listen_start` is also accepted with the `service` choice. On failure or `busy`,
  use the client's recording with `transcribe`. Old clients can keep using
  `transcribe` regardless of the stream flag. Only a finished phrase is eligible
  for retention, and only if keeping recordings was enabled.
- `cancel_voice { operation }` → null. Optional operation ids (1–128 bytes)
  belong to the sending connection. Stop cancels its live phrase, partial/final STT or TTS,
  dropping the future and cleaning the child tree and scratch without closing
  the chat socket; another connection cannot cancel it. Duplicate active ids
  are rejected. Older clients may omit the id (then only disconnect cancels).
- The server prepares speech only for `auto`, `server` and `service`. Download
  redirects must stay on public HTTPS addresses. `VoiceConfig.prepare_in_background`
  is optional on the wire. `save_voice` leaves it unchanged when omitted by an older client.
  When present, `VoiceServer.preparation` reports `queued`, `getting_ready`, `ready`, `off`,
  `low_disk`, `offline`, `metered`, `failed` or `unsupported`. The progress counters are bytes.
  `install_voice` is the manual check. It shares the same download worker and verifies the same
  size and SHA-256 pins, then checks the speech engines. Follow it with `get_voice`.
  The app can start the microphone after a short wait only within 60 seconds of
  the tap in the foreground chat. After `low_disk`, `offline` or `metered`, or
  a longer wait, it shows status only and requires a new tap.
  `not_found` from `transcribe` or `speak` means the server's engine isn't ready.
- `delete_voice_recordings` → `VoiceConfig`.
- `ServerInfo.voice` stays "the server can transcribe now" (older apps show
  their microphone by it); `ServerInfo.voice_engine` carries the choice.
  `ServerInfo.voice_talk` says whether to offer new voice conversations.
  `false` leaves dictation in place. If absent, keep the older behaviour.
  `VoiceConfig.talk` explains the offer in Settings. It is `offered`, `key`
  (missing key), `standard` (only the default standard voice), `preparing`
  (natural voice not ready yet) or `off`. Older servers omit it. `save_voice`
  ignores it.
- `voice_changed { engine, voice, route_changed, talk? }` is broadcast after a
  save and when the offer changes. `talk` matches `ServerInfo.voice_talk`.
  A change in availability alone sets `route_changed` to false and leaves
  ongoing conversations alone. The event carries no audio, transcription,
  URLs or keys. Current clients
  release capture when the route changes or is turned off. Older clients
  need updating to act on this event.
- `openrouter` reuses an API-key credential only from a provider configured at
  the exact canonical HTTPS OpenRouter `/api/v1` address, or an eligible
  `OPENROUTER_API_KEY` saved in Passwords & keys. The dispatch address is fixed
  server-side, uses TLS verification, no redirects, bounded responses and the
  same per-operation cancellation. `save_voice` rejects it without a key.
  `openrouter_voice` accepts only the stock voice IDs listed in settings.
- A voice-off client can offer an inline explicit engine choice, then call
  `save_voice` and resume `start(true)`. Opening that choice must not open the
  microphone or send audio. An available key does not change Automatic.

## Terminal chats (lean)

`create_session { lean: true }` starts a terminal chat (`SessionInfo.lean`,
sent only when true; ignored for private and bot chats). Its model is offered
only the coding tools (`read`, `write`, `edit`, `bash`, `job`, `grep`, `glob`,
`task`, and `web_search`/`web_fetch` when they are on) and a short prompt:
no skills index, no contacts, and of memory only the user profile. Edits still
report a language server's diagnostics. The terminal app and `tessera run`
(unless `--all-tools`) set it; the apps don't, and their chats keep every
tool wherever they are opened. Forks and rewound copies keep the flag. Old
servers ignore the field; old clients never send it.

## Subagents

The `agent` tool runs subagents in the background unless `wait: true`.
`update_session { subagents: false }` switches subagents off for a chat
(`SessionInfo.subagents`, default true and sent only when false): its model
is no longer offered `agent` or `agents`, and its instructions don't mention
delegating. A model can only run the tools it was offered.

Children are sessions of kind `subagent` with `parent_id`, except those with
`SessionInfo.internal`: harness helpers such as the background memory review,
which clients never list (what the review learned still arrives in the chat
as a notice with `learned` items), and which search skips. Their
`SessionInfo.steps` counts tool calls, and the tool result's `details`
lists `{ name, session_id, background }`. In a chat run by Claude Code, both
its own `Agent` helpers and Tessera helpers started through `mcp__tessera__agents`
(`action: "start"`, the native `agent` task shape, background unless `wait: true`)
set `SessionInfo.parent_call` to the UI's tool-call id. Native Tessera helpers
now also set that link. Optional `SessionInfo.helper_owner` is `"tessera"` or
`"claude_code"` (serde default: absent). This is ownership, not the provider:
Tessera-owned helpers, including bridged ones on any model, accept normal
messages and continuation. CLI-owned mirrors are watch-only (`send` is refused);
`abort` stops that helper alone through the CLI's task-stop control. Older
sessions with a call link and no owner remain conservatively watch-only in
clients. Stopping the chat stops its helpers, and deleting it removes them. The result's `details`
has the same `subagents` list (native Claude helpers also have `subagent`, the
card of older clients). Bridged helper usage contributes to the parent's
counter and is logged once under the helper's own model. Private Claude Code
chats have no bridge.

The native `agent` and bridge `agents` task objects accept optional `cwd`:
an existing server folder (relative to the chat cwd or absolute). Canonical
paths must remain inside the chat cwd or its configured allowed folder scope;
read-only folder ceilings and protected paths are retained. Worktree isolation
uses that folder's repository/subdirectory and checks the repository root too.
This never grants new machine permissions or selects a remote-machine cwd.

Shared display-only presentation maps known CLI tool names and argument keys
(e.g. `Bash`/`command`, `Read`/`file_path`) to native kinds/inputs. Unknown and
external MCP identities stay raw. Persisted `AssistantPart::ToolCall.name` and
arguments remain the execution/audit identity, never canonical dispatch input.
`ToolResult.details.duration_ms` is an observed execution interval or a reported
CLI interval, not inferred entry spacing; absent remains unknown. Existing
`diff`, `path`, `exit_code` and `interrupted` detail keys drive the same app and
terminal cards. Successful bookkeeping is folded/quiet, never deleted from
the transcript or expanded audit; pending, approval and failures stay visible.
Native background commands also return optional `ToolResult.details.job_id`
and `background: true`, both for an explicitly backgrounded command and one
that continues after its foreground timeout. The id belongs to Tessera's
`job` namespace; CLI `task_id` values are not mapped to it. This metadata does
not invent an exit code or completion for a still-running command.
Once such a command has ended, its step is sent again in `entries_changed`,
before the `session_updated` that no longer lists it: `background` is then
false, `went_on` true, with `duration_ms`, `exit_code`, `failed`, `stopped`,
`by` (`person` or `restart`), `why` and the end of its `output`, each where it
is known. `content` stays what the model read.
`SessionInfo.role` says what a subagent is for: the agent definition it was
started with (`explore`, `review`…), or Claude Code's subagent type
(`Explore`, `Plan`, a custom agent; `general-purpose` when it gave none).
Clients show it next to the name. In a Claude Code chat its task tools
(`TaskCreate`, `TaskUpdate`; `TodoWrite` in older versions) keep
`SessionInfo.task.plan`, as Tessera's `task` tool does (the goal stays), and its
`AskUserQuestion` comes as asks one after the other, each on a page of its own
(`BoardAsk.alone`): a `choice` with what each option means (`about`) plus
"Something else…", then a `text` ask. The answers go back to Claude Code and
into the result's `details.answers` (question → answer), for the chat's lines. Each subagent has a budget
(`agent.subagent_steps`, default 40 tool calls; `agent.subagent_minutes`,
default 15). When it runs out, the subagent is asked for its report with no
tools offered, and it is stopped three minutes later. A report is delivered
to the parent as a user entry with author `subagent:<child id>`, or as
steering if the parent is busy. The parent resumes on its own once a batch
is complete. `abort` or `abort_all` on the parent also stops its foreground, waiting and
background subagents, with no automatic follow-up. When helpers are still
working, the parent gets an info notice naming those being stopped before
cancellation; Claude Code's watch-only helpers stop with their parent too
(in a private chat the notice stays only in that chat). Output from a
subagent that was stopped mid-work is labelled as notes, never passed off
as a report. A cancelled helper waiting for a slot becomes `interrupted`,
not a waiting helper that could still start.

Helper limits: one call may start up to 32 helpers. Each chat may choose its
own helpers at once, tool-call budget and minute budget in Chat options →
Chat settings → Helpers. `set_chat_helpers { session_id, limits: { at_once?, steps?, minutes? } }`
→ `SessionInfo`; fields left out follow the server defaults, 0 means no limit.
Whole numbers up to the wire's u32 range are accepted, without preset buttons.
The optional `SessionInfo.helper_limits` survives restarts; an empty object
clears it. Helpers cannot set their own limits or start more helpers.

`get_helpers` → `HelperSettings { enabled?, at_once, default, max, steps?, minutes?,
capacity? }`; `set_helpers { at_once, enabled?, steps?, minutes? }` → `HelperSettings`
sets the defaults for chats without their own choice. All three allow 0 for
no limit. Saved in `[agent] max_subagents`, `subagent_steps`, `subagent_minutes`.
Legacy config `max_subagents = 0` reports `enabled:false` and remains disabled
when any defaults are round-tripped, including by older clients. Without the
new `enabled` field, a request's at_once=0 keeps its legacy disabled meaning.
Explicit `enabled:true, at_once:0` means unlimited and saves 4294967295;
`enabled:false` saves 0. The UI has a distinct Allow helpers checkbox.
Old clients' `set_helpers { at_once }` preserves the other defaults; old
servers omit the additive fields. Settings → Models uses number fields and
explicit No limit checkboxes, with a warning about plan usage/cost.

Concurrency changes wake waiting helpers at once; lowering never stops ones
already working. Server-disabled overrides even explicit chat limits and is
rechecked after lane/server waits at the start boundary. Step/time budgets
are captured when each run starts, not while waiting. Each call reserves one
remaining finite step atomically (parallel batches too). Consumption occurs
at release: native tool.run or Claude hook/permission allow. Over-budget
calls report “Budget exhausted; not executed” and keep the final-report turn.
No limit reserves no finite steps. Claude hooks/callbacks/bridge dispatch
share one claim per exact call id/name/input; proposed calls alone consume
nothing. Refund only on trusted Tessera denial of that exact call id or when
never released. An independent CLI self-refusal stays consumed, even with
"not performed" result text; execution can produce the same shape. Restart
returns only never-released claims; released-but-unconfirmed units remain consumed.
Monotonic per-session revisions always persist complete public and internal
snapshots together, with no unchanged-state/NULL coalesce shortcut; stale
writes nothing and emits no event. A losing UI settings write gets a plain
reload-and-retry conflict.
AskUserQuestion requires a nonempty call id; duplicate callbacks share one
question/outcome and cancel independently. Its shared owner validates/commits
the live claim while queueing the affirmative reply; release succeeds only
if at least one callback queues it. All failed/cancelled callbacks return a
never-released claim. Roles intersect current user ceilings at admission.
Automatic restarts and intermediate report/format retries retain accounting,
input hashes and the deadline; terminal run completion clears call records,
keeps the aggregate, and rejects late callbacks. Explicit continuation starts
a fresh allowance. Unfinished helper roster slots are reserved atomically
before session creation and released on failed creation or completion. The server's own
capacity (memory and processors, or `agent.helper_capacity`) applies across
all chats; low memory holds new helpers. Single-slot providers keep a lane
so only one helper requests their model at a time. Waiting helpers send
`SessionInfo.helper_queued: true` with status `running` (old apps can decode
and stop them). The flag clears when admission ends and is reset on restart.
An accepted helper is published as `running` from its first update. Do not
infer a slot wait from `idle`, zero steps, or a report missing from the loaded
history. If an older server omits the flag, a busy helper is shown as working,
not waiting. No-limit choices don't bypass capacity, memory protection,
provider lanes or the loop detector.
The `settings` tool offers `chat.helpers`, `chat.helper_steps`, and
`chat.helper_minutes` only for this chat; 0 / `"no limit"` removes a limit,
null restores the server default. Changes require user approval and the
agent must only request them when the user asks.

Other limits:
- 64 unfinished background subagents per conversation, 256 per server.
- Every task's model is checked before any subagent starts, so one bad task
  can't leave half a batch running.
- Reports share a budget of about 64k characters per batch: each gets 4k–24k
  and a longer one is cut at a paragraph break. The agent can read the whole
  report with `agents { action: "report", name }`, which only works for that
  conversation's own subagents.

Subagents v2 (all model-facing; clients only see the resulting sessions and
entries):
- **Agent types.** A task's `agent` names a definition: built-in `explore`,
  `review`, `research`, or a Markdown file in `~/.config/tessera/agents/` or
  a project's `.tessera/agents/` (frontmatter `name`, `description`,
  `tools`, `model`, `readonly`, `network`, `max_steps`, `max_minutes`; the body is added
  to the child's system prompt). Every definition's budget is clamped to
  the configured helper limits, again at launch/continuation. Project
  definitions can only narrow tools and permission, never grant network.
  Unknown names are refused before anything starts. The settings folder
  stays closed to tools: `agents { action: "types", name? }` lists the types
  available (tools, model, read-only, effective budget and network; one with
  its instructions) and `agents { action: "define", name, text }` saves one
  of the user's types (`write:agents`; refused in read-only chats and to
  helpers). Default/Ask approval cards show the full file, effective budget
  and network grant. Auto/YOLO saves without a card, like `skill_manage`.
- **Read-only helpers' commands.** A read-only helper gets `bash_readonly`
  instead of `bash`/`job`: no stored secrets, nothing in the background,
  build output and temporary files in a private scratch folder (removed
  when it finishes). Where the chat's sandbox is on and can confine writes
  (Landlock ABI 2+), any command runs with writes allowed only there and
  without the network unless the helper's type (the user's or a built-in
  one) says `network: true`; elsewhere only git reads, searches and listed
  cargo commands run (`policy::review_command`). On a server without that
  sandbox, these cargo commands run the project's own build scripts and
  tests unconfined: they can change files, read user-accessible files and
  use the network regardless of `network: false`/`CARGO_NET_OFFLINE`.
- **Structured output.** A task's `output` (JSON schema or format text)
  makes the report compact JSON: checked, with one retry, then passed through
  as text with a note. JSON reports are never shortened.
- **Isolation.** `isolation: "none"` (also accepted as `"shared"`) uses the
  chat's files. `isolation: "worktree"` runs the child in a detached git
  checkout under `.git/tessera/worktrees/<child id>` (its `SessionInfo.cwd`
  points there while it runs). Its changes become a patch artifact; the
  report's header line summarises them; `agents { action: "apply" | "discard",
  name }` applies (all or nothing, refused on conflicts) or drops them.
  Refused outside git repositories. Leftover checkouts are saved and removed
  at startup.
- **Continue.** `agents { action: "message", name, text }` appends `text`
  to a finished child's history and runs it again in the background with a
  fresh budget; the new report arrives like the first.

## Rewind and the session tree

`rewind { session_id, to_seq, files, conversation, dry_run }` →
`RewindResult`. `to_seq` is the last entry kept: to undo a user message and
everything after it, pass its `seq − 1`. If `to_seq` falls between an
assistant message and its tool results, it is moved back to before that
message (the result's `to_seq` says where it went). At least one of `files`
and `conversation` must be set; `dry_run` changes nothing and returns what
would happen (show it before asking the user to confirm). Refused with
`busy` while the session or any of its background subagents is running (a dry
run isn't, where `ServerInfo.edits_messages` is set), and for private chats and
subagent sessions.

- **Files.** Every file changed after `to_seq` by `write`/`edit`/`lsp rename` (in the
  session or its non-isolated subagents) or by `agents apply` is put back as
  it was (`restored`). Files created after `to_seq` are deleted (`deleted`)
  only if they are unchanged since the agent last wrote them; otherwise they
  are left alone and listed in `skipped` with a reason. A restored file that
  also had later changes by other means is still restored, with a line in
  `notes`, if the last dry run in the chat showed it as it is. What was changed
  after that (while the user was asked) is never overwritten or deleted: the
  file is in `skipped`, "changed meanwhile, by a command or by hand".
  **Changes made by shell commands are not undone**: those commands
  are listed in `not_undone`. When only files are rewound, the agent gets a
  user entry with author `harness` saying what was undone.
- **Conversation.** The session keeps its id; entries after `to_seq` are
  removed (`removed_entries`) and new ones continue from `to_seq + 1`. The
  full pre-rewind history, with its file snapshots, is first copied to a new
  archived chat titled "<title> (rewound)" (`branch`). Connected clients get
  `session_rewound { session_id, to_seq }` (drop local entries after
  `to_seq`, then refetch with `get_session`), followed by `session_updated`.

`edit_message { session_id, seq, ts, content, attachments, client_id, voice,
files }` → `RewindResult` changes a message the user sent, in one step: work in
the chat is stopped, the history from entry `seq` on goes (as in a conversation
rewind, with the whole chat kept in the archive), and `content` starts the next
turn. No other message comes in between. What waited in the queue stays there
and follows. `ts` is that entry's time: when another entry has taken its place
the answer is `conflict` and nothing happens. Whatever else is refused, or can't
be saved, leaves the history, the queue and the archive as they were. A repeated
`client_id` changes nothing (`branch` is absent then). `files` as in `rewind`.
Only where `ServerInfo.edits_messages` is set; elsewhere clients send `rewind`,
then `send`.

A message the user sends in an archived chat brings it back to the list.

Session tree: `fork_session` copies ("Branch of <title>") and `rewind`
branches (archived) are `chat` sessions whose `parent_id` is the session they
came from, so `list_sessions` is enough to draw the tree (subagents,
`kind: subagent`, are not listed; a `parent_id` that isn't in the list means
the parent was deleted). Clients showing a chat's subagents must filter
children by `kind == subagent`.

## Private chats

`create_session { private: true }` makes a chat that lives only in the
server's memory. The store keeps it outside SQLite, so it never reaches the
database, write-ahead log, FTS index, artifacts or tool-run records.
- Tools: `web_search` and `web_fetch` only.
- Prompt: minimal, with no memory, profile, skills or project context.
- No memory review.
- Titled locally from the first message.
- Summarised only by its own model, never the utility model.
- Can't be forked.
- `delete_session` wipes its text from memory and removes it. A server restart
  also discards it.
- Only the device that made it sees it (the server enforces
  it, by the connection's login): no other device, web browser or terminal
  app gets it in `list_sessions`, any event about it (`session_updated`,
  entries, stream, approvals, notices, `notification`s, web views, files) or
  its notifications in `list_notifications` / `pending_notifications`, and
  every request naming it (or its boards, files, approvals) fails with
  `not_found`, as for a chat that doesn't exist. The same device reconnecting
  keeps it; `revoke_device` (signing that device out) deletes its private
  chats at once. A session started under a private chat is private too, and
  that device's. The server itself (no device) sees all.

Clients must not persist anything from private chats.

## Secrets and logins

Settings → Passwords & keys in the apps.
`save_secret { name, kind, description, fields, remove_fields, ask, hosts,
bots?, on_server?, on_machines?, new_name?, machines_default? }` creates or edits a `token` (one
value, `$NAME`), a `login` or a `custom` set of fields, and returns its
`SecretInfo`. Fields become `$NAME_FIELD`, e.g. `$SHOP_USERNAME`,
`$SHOP_PASSWORD`. A `totp` field holds a base32 seed and provides
`$NAME_OTP`, the current 6-digit code; the seed itself is never passed to
commands. Values are write-only: an empty value keeps what is stored, a new
one replaces it, `remove_fields` drops fields. `bots`, `on_server` and
`on_machines` left out keep what is set (a new secret: any chat, this server
only); `bots: null` makes it any chat's again. `new_name` renames it, keeping
its values and settings (refused when taken, or when a field would then set a
reserved variable); agents' saved commands that use the old name stop getting
it. `list_secrets` returns `SecretInfo` { `name`, `updated_at`, `kind`,
`description`, `fields` (names), `ask`, `hosts`, `last_used`?, `bots`?,
`on_server`, `on_machines`, `machines_default`, `chat`?, `from`?, `was`? }: `from` is the id of the
chat it was typed or entered in (that can be deleted since), `was` the names it had before it was
renamed. Both are absent from older servers and for those saved before. No request or event ever
carries a value, its length or a masked form. `delete_secret { name }` removes one; `set_secret
{ name, value }` is the old way to store a token.
The `description` is the title the apps show. `set_secret_title { name,
title }` → `SecretInfo` changes only that. `suggest_secret_titles` →
`[SecretTitle { name, title, suggested }]` lists the ones whose titles say
little (empty, the name itself, "saved from a chat", "…, typed in a chat")
with a clearer one made from the name, kind, sites and machine names (never a
value; no model involved), for the user to apply. New ones get a clear title
when saved: a known key format's label ("GitHub token"), the agent's `title`
in `save_secret` (refused when it holds one of the values), else one made the
same way.
- Who can use it (`bots`): absent = any chat, bot chats included; a list of bot
  ids = only sessions acting as one of those bots (an empty list: none). A
  session acts as its `bot_id`, in a channel as the bot speaking; subagents
  carry their root's bot (`bot_id` is copied when they start) and a bot's
  jobs run as the bot. Private chats and helper sessions never get a secret.
  For any other session a secret it may not use doesn't exist: it isn't in its
  instructions, a command naming it gets nothing, and a value typed into it
  becomes `[a stored secret]`. Removing a bot removes it from every list.
  `tessera_proto::bot_allowed` is the shared rule (machines use it too).
- Where (`on_server`, `on_machines`, `machines_default`): `on_server` covers
  `bash` and the browser on this server. Machines: with `machines_default`
  the secret follows the setting for all passwords (`SecurityInfo.
  secret_machines`: `off` none, `picked` the ids in `secret_machines_picked`,
  `all` every machine, also later ones); without it, exactly the machine ids
  in `on_machines`. Stored secrets without the flag follow the setting unless
  they named machines (so `off`, the default, changes nothing). `save_secret`
  with `machines_default` switches; without it a non-empty `on_machines`
  (an older app) makes them its own, and leaving `on_machines` out keeps
  everything. A command naming a secret this session may use, but not there,
  is refused with where it does work and that the user can allow it in
  Settings → Passwords & keys. The machine's own rules (its folders, commands,
  who may use it) still decide what runs there: the server checks them before
  anything is sent and the machine again. Values go only in that one
  command's `node_call` (`NodeCall.env`, over the end-to-end channel), are
  never logged on either side, and both sides remove them from output.
- Enforcement: on the server, when a tool asks for a command's environment
  (`ToolHost::secret_env(session_id, command, place)`), for every engine,
  including tools a Claude Code chat calls through Tessera.
- Least privilege: a command receives only the variables it names (`$VAR` or
  `${VAR}`).
- Approval: a secret for any chat with `ask` (the default) asks before the
  first command in each session that uses it (not in auto mode for `bash`).
  The bots a secret is for never ask for it. Asking a bot that may use
  secrets the caller can't (`message_bot`) asks first; a session can't change
  or delete another bot's job with `schedule`.
- Redaction: every secret value (a token, a password, a one-time code's
  seed, any field but `username`, `email` and a plain `url`) of 4 characters
  or more is removed from all output that could reach a model, whoever may
  use it: values under 8 characters only as whole tokens (never inside a
  longer word or number), longer ones wherever they appear. So are the
  base64, hex and URL encodings of values of 8 characters or more, and the
  HTTP basic-auth form of a login's username (or email) and password.
  Emails and distinctive usernames (6 characters or more with a digit or
  symbol, not this computer's own user or host name) are removed too;
  usernames of letters only (`root`, `admin`, a first name) and plain
  sign-in addresses are not secrets and stay readable.
- The agent's instructions list the name, kind, variables, description, hosts
  and (when not just this server) machines of each secret it may use, never
  values; descriptions are redacted first.
- Reserved names: a secret or login field can't produce a variable that
  changes how programs run (`PATH`, `LD_*`, `BASH_ENV`, `NODE_OPTIONS`…).
- Stored in `auth.json` (0600, made owner-only again at start), secrets saved
  before `bots`/`on_server`/`on_machines` existed read as any chat, this server.

`save_chat_secret { session_id, call_id, fields: SecretEnv, chat_only?: false }`
→ null is app-only secure entry for a completed Claude `save_secret` tool card.
The card's `details.secret_entry` holds name/title/reason/kind/url and, once
saved, `saved: true`, never values. `title` and `reason` are one line each, in
words for the person. Until it is saved or the person writes something else,
the chat waits for them: `SessionInfo.now.needs` has it, with the kind `login`.
The bridge schema accepts only those metadata fields and action (`request`/`list`). The request verifies that card, live
capabilities and saving policy, refuses used cards/taken names/Claude sign-in
credentials, and writes the vault directly, not model messages. `fields` Debug
is redacted like machine command environments. An `entries_changed` updates
the card. Card-only saves confirm "Saved securely in Tessera." and keep Claude's
safe resume link and warm process. If transcript redaction finds earlier values,
a warning explains that plaintext remains in Claude's history (never edited by
Tessera), drops the resume link and reconstructs sanitized history next turn.
Bridge schemas and credential names refresh between turns; card-only entry does
not replace the frozen appended context. Older apps can use Settings →
Passwords & keys instead; existing requests/events remain unchanged.
Secrets typed into a chat (with `save_secrets_from_chat`, the default):
- `send` and `edit_queued`: values in a known key format are saved as tokens
  (named after what they are, e.g. `ANTHROPIC_API_KEY`, `_2` when taken) and
  replaced by `$NAME` before the message is stored, queued or sent anywhere;
  stored values typed again are replaced too. A Tessera device token is only
  removed. Private chats save nothing (the value becomes `[removed: …]`).
  Passwords, PINs and codes that a sentence names ("The router password is
  …") likewise: a password as a login (`ROUTER`, in the message
  `$ROUTER_PASSWORD`, with the username when the text has one), a PIN or code
  as a token (`$GATE_CODE`). `set_goal`, the instructions of `compact` and the
  text of `answer_board` too.
- `server_info.takes_typed` says that the server does so, and what becomes of
  them: `auto`, `ask`, `chat_only` (`secret_saving`), or `off`. Absent from
  older servers, which know the key formats alone. A client that shows a
  message before the server has answered puts a mark in place of each value
  the server will take out (the rules: `crates/core/src/tools/typed.rs`, for
  the apps `lib/typedSecrets.ts`), and never shows one as typed.
- The agent's `save_secret` tool saves what the user typed (only values that
  appear in the user's own messages of that chat, never over an existing
  secret) and rewrites every stored entry of the chat holding a value
  (messages, tool calls and results, reasoning, summaries; reasoning signed by
  a provider when the turn ends). Clients get `entries_changed { session_id,
  entries }`: replace the shown entries with those `seq`s.
- Either way the chat gets an info notice starting
  `Saved to Passwords & keys: NAME (what)…` that names the variables
  (`$NAME`…), never values. For values stored before it is `Your message held
  the stored secret $VAR (what); …`. `what` is its title in Passwords & keys.
  Clients read them for the mark that stands at `$VAR` in the message ("Router
  password, saved"), and draw the notice itself only for a value that has no
  such mark. A notice says what was then: what the mark says now (its title,
  or that it was deleted) comes from `list_secrets`, also under a name in `was`.
- Where they go follows `secret_saving` (`SecretSaving`): `auto` as above;
  `ask` and `chat_only` keep new ones for that chat alone
  (`SecretInfo.chat` = its id; only that chat and its subagents may use
  them, other chats get `[a stored secret]` when they type the value). Their
  notice starts `Kept for this chat only: NAME (what)…` (same shape as the
  saved one). With `ask` each one (not one-time codes) gets its own notice
  instead, waiting for the user: `Save to Passwords & keys? NAME (what) was
  taken out of your message and is kept for this chat only until you
  decide; the agent uses it as $VAR without seeing the value.` Clients show
  it as a card and answer with `decide_chat_secret { session_id, name,
  choice: "save" | "chat_only" | "forget" }` → null: `save` makes it an
  ordinary secret (any chat, asking first), `chat_only` keeps it as is,
  `forget` deletes it. The notice is rewritten (`entries_changed`) to the
  saved or kept notice, or `Forgot NAME (what): …`. `delete_secret` on a
  kept one is `forget`; `save_secret` can't rename a kept one. Deleting the
  chat deletes what it kept (what it saved for any chat stays: `from`). With `ask` the agent's `save_secret` asks for
  approval (always, even in auto mode; no values in the request); denied, it
  keeps the login for the chat only. With `chat_only` it keeps it for the
  chat without asking.

## Security settings

`get_security` → `SecurityInfo`: the sandbox mode (`auto`, `strict`, `off`),
its status line, whether it is complete and a hint when not (or when the
server runs as root), Tessera's protected folders, the folder rules
(`{ path, write }`), `ask_outside`, `redact_patterns`, `require_e2ee` and
`save_secrets_from_chat` and `secret_saving` (left out by older servers:
read it as `auto`), `secret_machines` (`off` | `picked` | `all`, default
`off`) with `secret_machines_picked` (machine ids), and `bot_handoff` (`on` |
`ask` | `off`, default `on`; both left out by older servers), and
`default_permission`: how much freedom new chats get, one value for all the
user's devices (`default` | `auto` | `ask` | `read_only`; left out until a
device sets it, and by older servers: apps then keep their own choice; a
Windows server, which has no command sandbox, reports `ask` until then, or
`read_only` when `[agent] permission` is that). Once
set, a new chat that no bot, parent or client choice decides for starts with
it (unset: `[agent] permission`), and `setup_status.permission` reports it.
`set_security { sandbox?, folders?, ask_outside?, redact_patterns?,
save_secrets_from_chat?, secret_saving?, secret_machines?,
secret_machines_picked?, bot_handoff?, default_permission? }` changes what is
given (`folders` replaces the list; paths must be existing folders outside
Tessera's own; `secret_machines_picked` replaces the list and keeps only known
machines; a revoked machine leaves it; `default_permission` can be changed but
not unset) and returns `SecurityInfo`. Agents have no request or tool for
these; their `settings` tool can change only everyday settings, each after
the user approves it. See [SECURITY.md](SECURITY.md).

## Voice Link

`create_voice_pairing {session_id}` issues a single-use code for an existing shared chat. A voice code can be redeemed only with native encrypted pairing and `voice_link: true` in the sealed hello. The sealed grant confirms `voice_link: true`. These new fields default to false. Old pairing and full logins are unchanged. Voice logins are rejected on plain and web-browser connections, and a web browser can't make their codes. `list_devices` includes the optional `voice_chat` id on voice entries so trusted clients can display the binding. It is omitted on other entries.

The encrypted voice connection accepts only `voice_link_open`, `voice_link_audio`, `voice_link_control` and `voice_link_close`. It does not receive ordinary chat events. See [VOICE_LINK.md](VOICE_LINK.md#wire) for frame sizes, sequence, control and `voice_link` updates.
## Devices

Every paired device (`DeviceInfo`): `{ id, name, created_at, last_seen?,
current, notify, online, computer?, client?, host?, model?, named? }`.
- `list_devices` → `DeviceInfo[]`, first paired first. `computer`: devices on
  the same computer share it (the id of the first of them paired); clients
  show them as one entry. `client`: `"app"` (desktop app), `"phone"`,
  `"browser"`, `"terminal"` (the `tessera` command), `"machine"` (paired only
  as a machine) or `"unknown"`; as the device said, else from the names
  Tessera's own programs pair with. `host`: its computer's own name as it
  reported it; `model`: a phone's model in plain words; `named`: the user
  chose the name. Older servers send none of these (each device its own
  entry).
- `device_hello { client, computer?, host?, model?, version?, platform? }` → this `DeviceInfo`.
  Sent by newer clients once per connection; fields left out stay as they
  were; it never changes the name. `computer` is the computer's key: a
  SHA-256 of the system's own id (`/etc/machine-id`, Windows' `MachineGuid`,
  the Mac's platform UUID) and its host name under a label of Tessera's own
  (`tessera_secure::computer_key`), the same for the desktop app, the
  terminal and the machine of one computer. It stays on the server.
- `rename_device { id, name }` → `DeviceInfo[]`. Renames the device and the
  devices shown on the same computer (not those paired only as a machine)
  and marks them `named`; 1 to 60 characters of one visible line. Logged.
  Refused for a computer that is only a machine: a machine's own name (what
  agents and approvals call it, `MachineInfo.name`) changes only on that
  computer (`tessera node name`, or its desktop app).
- `revoke_device { id }` → null: signs it out at once (its connections close)
  and ends its machine login.
- Event `machines_changed` also follows a rename and a `device_hello` that
  changed something: fetch `list_devices` again.

Which devices share a computer: those that reported the same key. A device
that reported none (an older program) joins a computer that did by an exact
match of that computer's name (its `host`, "Terminal on <name>", "<name>
(desktop app)", or the machine it is), only when exactly one computer has
that name and no device of the same kind is there or joins with it. Phones
and browsers never join by name, and devices that reported nothing never make
a computer among themselves.

## New versions

How it works: [UPDATES.md](UPDATES.md). Not to be mixed up with `get_app_update`
and `read_app_update` (`tessera updates`: builds a server offers apps before
0.3.0; later apps ask for none).

- `get_updates` → `UpdateStatus { current, latest?: ReleaseInfo, available,
  checked_at?, problem?, check, auto, way, step?, last?, computers }`. Older
  servers answer "unknown method".
- `check_updates` → `UpdateStatus` once it looked; one look at a time, a
  second request gets the same answer. `problem`: why it couldn't.
- `install_update { version, computers? }` → `UpdateStatus` at once. Only
  `latest.version`, only when `way` is `itself`; a second one while it is
  going on changes nothing. With `computers` the user's other computers follow
  once it has proven itself (when the server runs `version` already: now).
- `update_computer { id, version }` → `UpdateStatus`: one other computer.
- `set_updates { check?, auto? }` → `UpdateStatus`.
- Event `updates_changed { status }`, to the user's own devices.

`ReleaseInfo { version, date, notes, page, sizes, manifest, signature }`:
`manifest` and `signature` are the published file to the byte, for apps to
prove themselves. `way`: `{ type: "itself" }` or `{ type: "by_hand", kind,
why, command? }`; `kind` (`ByHand`: `source`, `image`, `apt`, `pacman`, `dnf`,
`nix`, `homebrew`, `snap`, `folder`, `unpacked` or `other`) says which
installation it is, for an app that shows commands from a list of its own.
`step { version, stage, percent?, since }`: `downloading`,
`waiting` (for running work, a minute at most; no restart yet), `restarting`.
`last { version, from, at, ok, message, by_itself? }`: how the last one went;
not `ok`: `from` runs (again), `message` says why in a finished sentence.
`computers`: `{ id, name, version, state, percent?, message?, command? }` with
`state` `current`, `ready`, `updating`, `offline`, `by_hand` or `failed`.

The connection ends at `restarting` and comes back within seconds as the new
version. For the next half minute `current` is new, `step` is gone and `last`
is still the one before: an update has succeeded, or failed, when `last.at`
changes.

`install_update`, `update_computer` and `set_updates` need the end-to-end
encrypted connection of a full device, or the server's own computer
(`unauthorized` otherwise, always for web browsers). The inbox entry for a new
version has the kind `update` and is always quiet.

## Machines

A machine is another computer that runs `tessera node` and connects with a
**machine login** (user guide: [MACHINES.md](MACHINES.md)). What
it allows, `MachineScope { folders: [{ path, write }], commands, ask:
"always" | "chat", timeout_secs, admin? }`, is set only on that computer and checked
there on every action; nothing in this protocol turns a machine on or widens
it. Defaults: no folders, commands off, `ask: "always"`, 300 s (max 14400).
`admin` ("Administrator"; sent only when not `off`): `"ask"` or
`"chat"` lets `run` actions with `admin: true` run outside the machine's
sandbox with `sudo` working; with `"ask"` each one needs `approved` (the
`machines` tool asks for it whatever the chat's mode), with `"chat"` it
follows `ask` and the chat's mode. It needs `commands`; machines refuse
`admin` runs while it is `off`, and turning it off stops running ones.
`stopped` (sent only when true) and `stops` (sent only when not 0): its user
pressed Stop on that computer (the Stop bar, its key, `tessera node stop`):
it refuses every action until resumed there, which only that computer can
do. The server refuses calls to it up front and drops the `desktop` tool for
it; "allow for this chat" for its screen is keyed by `stops`, so it ends with
each Stop. Each turn keeps the Stop counts it was accepted under (every
machine's, and the server computer's own `stop.json`), with its session, also
across restarts: `NodeCall.stops` is that turn's count for the machine (0 if
it didn't know it), and the machine refuses a call whose count isn't its own.
The server refuses such calls up front once it knows the higher count, and a
higher count on a machine of the server's own computer ends the server's
older turns.
A scope set on the machine (presets, `scope --set`) keeps both.

Any device:
- `list_machines` → `MachineInfo[]`: `{ id (device id), name, os, version,
  online, last_seen, paused, scope, sandbox, sandbox_ok, running }`.
  `sandbox_ok` false means the machine refuses commands (no Landlock).
- `set_machine_paused { id, paused }` → `MachineInfo`. Pausing fails the
  actions waiting on it and tells the machine, which stops what runs and
  refuses new ones; resuming never goes beyond its scope.
- `revoke_machine { id }` → null. Fails what waits on it, tells the machine
  to turn itself off (it records that locally) and refuses its hellos until
  it is turned on again on that computer (a higher `generation`). Revoking
  the device (`revoke_device`) revokes its machine too.
- Event `machines_changed { activity? }`: fetch `list_machines` again. Sent
  when machines come and go, change scope, pause, and when actions start or
  end. `activity: true` (left out otherwise): an action started or ended, so
  only `running` and `recent` are new, and an app that shows neither has
  nothing to fetch. An older server never sends it.

Machine logins. A token is either a device's own login (everything a device
may do) or a machine login, which may only send `hello` (answered without the
server's folders or default model), `node_hello` and the other `node_*`
requests; anything else fails with `unauthorized` ("this login belongs to a
machine…"), and it never gets the chats' events. There are two kinds:
- A device paired as a machine (`PairHello.machine`): its only token.
- `machine_login` → `MachineLoginGrant { device_id, token }`, asked with a
  device's own login: a machine login for that device's machine side (the
  computer the desktop app or `tessera connect` runs on), under the same
  device id. Each call replaces the one before. `tessera node enable` (given
  the app's login on stdin, or using `tessera connect`'s) and `tessera node
  run` ask for it and keep only that in `node-server.json` (`"machine":
  true`); with a server that doesn't know `machine_login` they stay on the
  device login. Revoking the device ends its machine login too.

A connection that said `node_hello` with a device's own login (machines from
before machine logins) is held to the same requests from then on; the
device's other connections are not.

When a machine pairs again, `node_hello` replaces its previous machine
entry only if both device records have the same computer key and client
kind (`device_hello` may supply the kind later). The earliest machine's
name, server pause choice and history carry over; the computer still
supplies its own scope, folders and administrator choice. Its previous
login is revoked without sending `NodeControl.revoked`, which would
switch off the shared settings on that computer. A different or unknown
computer key is never merged, nor is an app with a separately paired
terminal on the same computer.

The machine's own connection (end-to-end encrypted, its machine login):
- `node_hello { name, os, version, scope, generation, sandbox, sandbox_ok,
  home?, computer?, host?, features?, guard_key? }` (`guard_key`: Tessera
  Guard's public key on that computer, hex (Windows); the server pins the
  first one it sees, and a machine that later reports another (or none) gets
  no actions until it is added again; `computer`, `host`: as in
  `device_hello`, kept for its device; `features`: the implemented backends,
  kept as `MachineInfo.features`) → `NodeWelcome {
  machine_id, paused, server }`, sent on every
  (re)connection. From then on the connection gets only its own `node_*`
  events, none of the chats' broadcast. A revoked generation gets
  `unauthorized`, and the machine turns itself off. Names are made unique.
  `features?: string[]` names built backends (`update` for new versions, `desktop` for native screen/input,
  `desktop_session` for Linux command desktop, `terminal`, `admin`, `sandbox`,
  `webviews`), not permission to use them. Local commands return the same list
  and the node's own `os` in `NodeStatus`. An absent list means an older node:
  clients fall back only to that node's `os` (old Windows has no desktop, terminals,
  administrator, sandbox or web views; macOS has no desktop or sandbox/full-home
  write access). An explicit empty list means no backends.
  `picture_read` supports images in checked file reads; `desktop_capture`
  implements Linux screen and window capture. Unknown names are ignored by
  clients. Settings only offer implemented choices;
  every operation still checks the node's locally chosen scope. Work in folders
  is always offered: its checked chosen-folder reads/writes need no backend
  capability; without a working `sandbox`, the preset sets `commands: false`.
- Event `node_call { call: NodeCall { call_id, action, session_id, chat,
  mode, approved, stops?, files_only?, live? } }` (`stops`: the machine's `MachineScope.stops`
  when the action was asked for; a machine refuses a call from before its
  user's latest Stop, even after a Resume. Older servers send none: then only
  the Stop itself, while it lasts, holds such calls back; `files_only`: the bot
  acting may only read files and list folders there, so the machine refuses
  anything else for it, looking at the screen included; `live`: see
  `node_reply` below), where `action` is `{ action: "read", path, offset?,
  limit? } | { action: "list", path } | { action: "write", path, content } |
  { action: "edit", path, old, new, all } | { action: "run", command, cwd,
  timeout_secs?, admin? } | { action: "desktop", desktop: DesktopOp, look? }`
  (`admin`: as administrator, see `MachineScope`; older machines ignore it
  and run the command in their sandbox. `desktop`: only to machines with the
  `desktop` or `desktop_capture` feature and desktop control on; `DesktopOp` is `{ do: "screens" }
  | { do: "screenshot", screen? } | { do: "move", screen?, x, y } | { do:
  "click", screen?, x, y, button, clicks? } | { do: "drag", screen?, x, y,
  to_x, to_y } | { do: "scroll", screen?, x, y, dx, dy } | { do: "type", text
  } | { do: "key", keys }`, with `x`/`y` in that screen's screenshot pixels;
  looking is a read, the rest are changes. Linux nodes with `desktop_capture`
  also accept `{ do: "capture", window? }`, where `window` names an X11
  window ID or Wayland foreign toplevel ID. Absent means the desktop.
  This variant is not sent to older nodes. `look`: a screenshot after
  acting). `mode` is the chat's permission mode and `approved` says
  the user approved this action in the chat; the machine refuses changes
  for `read_only` chats and anything unapproved while it asks for
  everything. Calls go only to the connection that said hello. A `run` may
  carry `env` { NAME: value }: the stored secrets its command names that the
  chat may use on this machine (`SecretInfo.on_machines`, who can use it as
  for `bash`). The machine sets them for that command only (names that
  would change how programs run are dropped), scrubs their values from
  progress, the reply and its log, and never writes them anywhere.
- `node_progress { call_id, chunk, stream? }` → null. `stream` is `stdout`
  or `stderr`. Each pipe holds unfinished secret suffixes independently before
  publication or truncation. Older nodes omit it and use one legacy stream.
  When stored values exist, command output from a legacy stream is withheld
  until that node is updated. Current-node command results are rebuilt from
  server-redacted progress so node-side truncation cannot expose a fragment.
  Then `node_reply { call_id, result: NodeResult { output, ok,
  refused, exit_code?, image? } }` → null (`image`: `NodeImage { mime, data
  (base64), width, height }`, a checked file picture or desktop screenshot).
  For a `run` with `live` whose output came as `node_progress`, `output` is
  only its last lines (how the command ended); an older machine repeats all
  of it. What hasn't left 5 s after the command ended stays on the machine,
  and the last `node_progress` says so in the output's own text. Only that
  connection's answers to calls
  routed to it count; anything else is refused.
- A foreground run can become a server-side `job` without any new wire action.
  The original call keeps its progress stream and node-enforced time limit.
- Event `node_cancel { call_id }`: stop it now (the chat stopped it, `job kill`
  requested a stop, or the server gave up `timeout_secs` + 30 s after sending it).
- Event `node_attest { nonce }` (machines with a pinned guard key), before
  every `node_call`: the machine asks its Tessera Guard to sign the Stop for
  `nonce` and answers `node_attestation { nonce, stopped, stops, generation,
  signature }` → null. The server checks the Ed25519 signature over
  `"tessera-guard-attest-v1\n{nonce}\n{stopped as 0/1}\n{stops}\n{generation}"`
  with the pinned key, refuses a stopped computer, a word older than one
  already seen, a bad signature or no answer within 5 s, and only then sends
  the call.
- Event `node_control { paused, revoked }`.
- Event `node_refused { call, reason }`: an action for this machine that was
  refused before it was sent (its reported scope, the chat's mode, a
  catastrophic command) or declined by the user. Only for the machine's own
  log: nothing runs and nothing is answered.
- Event `node_update { manifest, signature }` (feature `update` only): a
  published release, as `ReleaseInfo` has it. The machine proves it with its
  own key, takes only a newer version and installs it on itself.
- `node_update_state { version, stage?, percent?, message?, retry?, by_hand? }`
  → null: how far it is with `version` (`stage`), or why it doesn't take it
  (`message`): `retry`, not now; neither, it tried and the version before runs
  again. `by_hand` (a `ByHand`): never by itself; it only says which
  installation it is, and the words and the command a person sees are the
  server's own. Sent again after each `node_hello` where it still holds.
- `node_scope { scope, name? }` → null: the scope (or, with `name`, its
  name: `tessera node name`) changed on that computer. Names are made unique.
- The server fails waiting actions when the connection drops or is
  replaced ("may or may not have finished"); the machine stops running
  actions when it loses its connection.

The `machines` tool (offered once a machine exists) maps `list`, `run`,
`read`, `ls`, `write` and `edit` onto these. It checks the reported scope
first so plain refusals come before an approval; approvals use
`ApprovalRequest { tool: "machines", summary: "on <name>: <command or path>",
arguments: { machine, machine_id, action, … } }`. A machine with `ask:
"always"` asks even in `auto` mode. A bot's own access (`Bot.machines`, see
Bots) narrows this further, checked by the tool and again by the server
before a `node_call` is sent; machine-hosted web views need `allowed`.

**Web views on a machine** ("Web views here", `MachineScope.webviews`, set
only on that computer). A web view board may run in a machine's browser
instead of the server's: `Whiteboard.host` is the machine's id (absent: the
server). It is set when the board is made, from the device the user last used
the chat on (opened it with `get_session` without `since_seq`, sent in it,
answered an approval, made a board, attached to or navigated one of its web
views): when that device is a machine (same device id) that is online, not
paused, has web views on and may be used by the chat, the board runs there;
otherwise on the server, and `local` boards always on the server. The host is
kept for the board's lifetime. Devices use such boards with the same
`browser_*` requests; frames are relayed by the server. Attaching while the
machine can't show it fails with the reason ("Desktop is offline").

The server drives the machine's browser with the DevTools protocol, tunnelled
through the machine's own connection:
- Event `node_browser { msgs: NodeBrowserDown[] }`, in order:
  `{ type: "start", run, scale? }`, `{ type: "cdp", run, messages: [JSON
  text] }`, `{ type: "stop", run }`, `{ type: "screen", url? }`. `run`
  numbers each start.
- `node_browser { seq, msgs: NodeBrowserUp[] }` → null (`seq` from 1 per
  connection, handled in order): `{ type: "started", run, product, speed_key,
  max_tabs }`, `{ type: "failed", run, error }`, `{ type: "cdp", run,
  messages }` (replies and events), `{ type: "stopped", run, reason?, crashed?
  }`, `{ type: "screen", shown, error? }`.

`screen { url }` ("Show on <machine>'s screen", only ever for a user's
`browser_show_on_screen`) shows `url` (http(s) only) in an ordinary, visible
browser window on the machine's desktop, with the web views' own profile, so
the user can finish there what a web view can't (a site's verification
check). The machine checks it as it checks `start` (web views on, enabled,
not paused) and needs someone signed in to its desktop. Its browser for web
views is asked to quit first (`Browser.close`, so it saves its cookies; it
reports `stopped` with the reason), then the window starts with no debugging
pipe or port and no automation flags (nobody drives it), security keys still
off, the same Landlock confinement plus read access to the display's X11
credentials, and of the desktop session only the display (`WAYLAND_DISPLAY`,
`DISPLAY`, `XAUTHORITY`, `XDG_RUNTIME_DIR`; no session bus, so no keyring).
It answers `screen { shown: true }`, or `{ shown: false, error }` in plain
words. While the window is open `start` is refused. `screen {}` (no `url`)
asks it to quit (it saves what changed) and is answered `{ shown: false }`;
the window closed by the user there sends `{ shown: false }` by itself, and
the server opens the pages being watched again. Pausing, switching web views
off or losing the connection closes the window too. Machines from before
don't answer: the request times out with "may need a newer version".

The machine refuses `start` unless web views are on, it is enabled and not
paused, and passes on only an allowlist of DevTools commands with checked
parameters (pages only at http(s), `about:blank` or HTML `data:` addresses; no
local files, other targets or profiles, browser settings, raw file paths or
file drops, extensions, cookies); anything else gets an error answer "refused by
this machine: …". Commands implemented by the node include `Tessera.act { session, chat,
mode, bot, action, target, board }` (the agent is about to act: checked
against who may use the machine and the chat's mode, and logged) and
`Tessera.discardDownload { guid }`, and `Tessera.chooseFiles { backendNodeId,
files: Attachment[] }` on a known page session. The last requires that exact
file-input node's current chooser event, accepts only selected bytes (8 files,
4 MiB total), stages private copies in its own browser folder (64 MiB per run),
then sends `DOM.setFileInputFiles` itself. Arbitrary host paths remain refused;
navigation/detach expires the chooser and Stop/revocation refuses the command.
It sets downloads and page attaching
itself, names finished downloads (`tesseraPath` in `Browser.downloadProgress`)
and stops the browser when idle (10 min), over its memory limit, paused,
switched off or disconnected.

Local only, on the machine (`tessera node status|enable|disable|scope|service|log
--json`): `NodeStatus`, `NodeService` and `NodeLogEntry` are exported with
the protocol types for the desktop app, which runs these commands on its own
computer. They are never sent to the server.

## Terminals

The user's own terminals (a login shell on a pseudo-terminal), opened from
the "new" menu. Only a paired device's own connection may send these: never a
chat, tool, bot, job, the in-process backend or a machine login (those get
`unauthorized`). A terminal belongs to the device that opened it; for any
other device it doesn't exist (`not_found` "that terminal isn't open any
more"). Opening and showing need a private connection: end-to-end encrypted,
or a plain one made on the server itself (`TerminalStatus.private`). A web
browser's login ("Open Tessera in a web browser") is never private and may
only ask `terminal_status`; anything else is `unauthorized` ("Terminals open
only from the Tessera app, not from a web browser.").

- `terminal_status` → `TerminalStatus { settings: { access, idle_minutes },
  supported, sandbox_ok, sandbox, strict, private, max_open, grace_secs, open:
  TerminalInfo[] (this device's, shown or put away), writable?: string[],
  recent: TerminalAudit[] }`. `access` is `off` (the default), `sandboxed` or
  `full`. Here `TerminalInfo.runs?` says what runs in one now (absent: nothing,
  or not known there). `writable`: the folders in the home folder a sandboxed
  terminal on this server can write to (absent unless `access` is `sandboxed`,
  and on older servers).
- `set_terminal_settings { settings }` → `TerminalStatus`. `sandboxed` needs
  the command sandbox on and complete; `full` is refused with `sandbox =
  "strict"`; `off` closes every terminal on the server. `idle_minutes`: 15 to
  240. Turning terminals on or giving them more needs a private connection
  (`unauthorized` otherwise); each time, the server sends a notification
  (also when a machine's `MachineScope.terminal` widens).
- `terminal_open { machine?, cols, rows }` → `TerminalInfo { id, machine?,
  place, sandboxed, shell, started_at }`. On the server when `access` isn't
  `off`; on a machine when it is online, not paused and its own
  `MachineScope.terminal` isn't `off` (it checks again). At most `max_open` (4)
  per device and place, 16 per place in all. One that was put away and in which
  nothing runs ends to make room, the one that waits longest first.
- `terminal_attach { id, cols, rows }` → `TerminalInfo`: show it on this
  connection again (after a reconnect or reload). The kept output (the last
  256 KiB) comes again first, from its offset, then the program is asked to
  redraw.
- `terminal_detach { id }`, `terminal_input { id, data }` (UTF-8, at most 64
  KB), `terminal_resize { id, cols, rows }`, `terminal_ack { id, upto }`,
  `terminal_close { id }` → null. Input, resize, ack, attach, detach and close
  are handled in the order sent. Input doesn't wait for the program: it waits
  in the terminal's own queue, up to 1 MB; past that more is refused and the
  terminal shows a line saying so. For a machine's terminal the server also
  holds at most 1 MB on its way there (a slow or stuck link: the typing, and
  a little for each other request); past that `terminal_input`, `_resize`,
  `_ack`, `_attach` and `_detach` for it fail (`bad_request`) until the
  machine catches up, `terminal_close` always goes, and nothing else on the
  connection waits for it.
- Events, only to the connection showing it: `terminal_output { id, seq,
  data }` (base64 bytes; `seq` is the offset of the first one) and
  `terminal_exit { id, code?, reason }`. A chunk that doesn't start where the
  last one ended is the kept output again: draw the screen afresh from it.

Flow control: the server (or machine) reads a terminal no further than 256 KiB
past what the device acknowledged with `terminal_ack` (after drawing it); the
program then waits. While no device shows it, only the kept output is held. A
terminal closes when its shell ends, on `terminal_close`, when its device is
revoked, and when terminals are turned off there. One in which a program runs
stays, shown or not. With nothing running it closes after `idle_minutes`
without input while a device shows it, `grace_secs` (10 min) after no device
shows it, or an hour after the last program ended when that was while nobody
saw it. Where nobody can tell what runs (Windows) it closes after 8 h without
input. `ServerInfo.started_at` (ms, absent on older servers) tells a device
that what ran before then has ended. The server keeps who, when
and where for each (`terminal-audit.jsonl`, the last 100), never what was
typed or shown; its log has ids only.

Machines ("Terminal from my devices", `MachineScope.terminal`, set only on
that computer: `tessera node scope --terminal off|sandboxed|full`), relayed
through the machine's own connection:
- Event `node_terminal { msgs: NodeTermDown[] }`, in order: `{ type: "open",
  id, device, device_name, cols, rows }`, `input { id, data }`, `resize { id,
  cols, rows }`, `ack { id, upto }`, `attach { id }`, `detach { id }`, `close {
  id }`, `signed_out { device }`.
- `node_terminal { msgs: NodeTermUp[] }` → null, in order: `opened { id,
  shell, sandboxed }`, `failed { id, error }`, `output { id, seq, data }`,
  `exit { id, code?, reason }`.
**Claude Code's setup** (`engine/claude_setup.rs`) uses the same terminals for two
fixed programs. `claude_setup { step, provider?, cols, rows }` → `TerminalInfo`
(ids start with `claude-`): `step` `install` or `update` runs Anthropic's
installer as published, `sign_in` the unmodified `claude auth login` of that
account. Nothing else of the request reaches a program. Any paired device's own
connection may, web browsers and plain connections too, as for entering a
provider's key, and with `access` `off`. Never machines, chats, tools or jobs
(`unauthorized`). One runs at a time: a newer one ends the one before (`exit`
reason `started again` or `continued on another device`). `terminal_attach`,
`_detach`, `_input`, `_resize`, `_ack` and `_close` work on it for its device
alone. Without a device it waits 20 minutes (a sign-in) or 2 hours (an
installer). It isn't in `terminal_status` or `recent`, and nothing shown or
typed is stored, logged or sent to anyone else.
`ClaudeCodeInfo` says what is missing: `next?` (the step), `blocked?` (why the
server can't do it, in words), `by_hand?` (Anthropic's command for the server's
system), `running? { step, terminal }` (what runs for the asking device),
`ends_at?` (epoch ms, when the sign-in ends at the latest). A server from before
sends none of them, only `hint`. `needs_guard?` is the name of the server's
computer while Windows refuses there what an AI starts, because Tessera Guard is
missing; it is looked at anew on every request, also without `refresh`.

A machine closes its terminals when it loses the server, is paused, revoked or
turned off, or its terminal setting changes; it logs `terminal_opened` and
`terminal_closed` (who and when) in its own log.

## Attachments

`send { attachments: [{ name, mime, data }] }` (base64 data). Limits: 10 files,
25 MB each, 50 MB per message.
- Images (png, jpeg, gif, webp) go to the model as images, and are also saved
  so text-only models and tools can use them.
- The apps send pictures as image parts of `content`, each with a text part right
  after it that has its name: `[Attached image: name · size]`, the note the
  server writes after an attached one, without a path. A picture without a name
  (pasted) goes alone.
- Other files are saved to `uploads/<session>/`: under the cache directory, or
  under `TESSERA_HOME`. The folder is 0700 and stays readable by the agent's
  tools and sandbox. The agent gets a line with the file's path. Text files
  up to 64 KB are also inlined.
- Names are reduced to their last path component.
- `delete_session` removes the session's folder.
- Private chats take text files and images only, and write nothing to disk.

The apps' composer turns pastes into attachments: pasted images (as files);
and text over 1,500 characters or 25 lines becomes `Pasted text.txt`
(`Pasted text 2.txt`, …), so the agent gets all of it inlined (up to 64 KB;
above that it is saved and read with `read`) without filling the text box.
On a phone or tablet the paperclip opens a small menu: "Take photo" opens the
camera app and attaches the shot, "Photos & files" is the normal picker. A
photo is an image like any other: shrunk to 2048 px on its longer side and
turned upright (the camera's orientation tag is applied, then dropped).

## Agents' notifications

The `notify` tool (and a test from Settings) stores a
`UserNotification` and sends `notification { notification }` to the devices
that take them (`DeviceInfo.notify`, set with `set_device_notify`; other
connections never get the event). A scheduled one is sent once with
`sent: false` (phones arm a wake-up for `due_at`) and again with
`sent: true` when it is due.

| Request | Returns |
|---|---|
| `set_device_notify { id, notify }` | `DeviceInfo[]` |
| `list_notifications` | scheduled ones (soonest first), then the latest 50 sent |
| `send_notification { title, body, session_id?, delay_secs? }` | `UserNotification` (at most a year ahead) |
| `pending_notifications` | legacy explicit agent messages only: `PendingNotifications { new, seen, next_due?, waiting }` for this device |
| `negotiate_notifications` | `true`: enable typed automatic `notification` events on this connection only; older servers reject it, and new apps keep the generic preference-aware `job_updated` fallback |
| `pending_notifications_v2` | the same shape, including typed automatic alerts; background callers understand `kind`/`quiet` and enforce previews/category preferences. `waiting` holds only chats that no entry tells of (servers before 0.3.0: a bot's chat, a schedule's run, a room), each with what it asks for in `says`; none that is muted, and none at night while it is quiet then |
| `ack_notifications { ids }` | `null`: shown (or deliberately not) on this device |
| `seen_notifications { ids?, session_id? }` | `null`; every device gets `notifications_seen { ids }` and removes them. `session_id`: the person was in this chat, so its `now.done` goes too |
| `cancel_notification { id }` | `null` |
| `list_notification_inbox` | the notification center: this device's scheduled reminders (soonest first), then up to 500 from the last 30 days (newest first, by `due_at`), read and quiet ones included; whatever the device's `notify` choice |
| `clear_notifications { ids }` | `null`: forget these sent ones (scheduled ones stay, and so does what still waits for the person); every device gets `notifications_seen { ids }` |
| `get_notification_policy` | `NotificationPolicy` shared by devices |
| `set_notification_policy { policy }` | the saved policy, preserving separately edited source rules |
| `set_notification_source { key, level, kind? }` | saved policy, level is `page`, `digest`, `silent` or null to restore. `key` is a `source_key`, or a chat's id whether or not it ever sent anything (never a private chat's). Optional kind narrows a source rule to one kind. Without it the rule is about the whole source and takes the place of those for single kinds. Undo does not replay old pages |
| `test_notification { delay_secs?, here? }` | urgent `UserNotification`, up to an hour ahead, bypasses source and device opt-outs. On every device, or with `here` only on the one that asks (servers before 0.3.0 ignore `here`) |
| `notification_deliveries { id }` | `{ device_id, name, delivered }[]`, only accepted OS posts count |
| `report_notification_delivery { ids }` | null, authenticated device's report, distinct from suppression acknowledgement |

### The notification center

Every app shows the same two lines, and the server makes them
(`engine/notify/lines.rs`): `who`, whose news it is (the name that chat, bot
or schedule has now), and `says`, what it wants or says ("Which color?",
"Run the tests?", "Finished: …", "Failed: …"). `says` never
holds a command or the service of a login, and a private chat's entry says
"Private chat" and "Needs you", "Finished", "Stopped" or "New activity". Both
are missing from servers before 0.3.0: `from`, `title` and `body`, which
stay as they were for older apps, stand in.

An approval, a question or a login that was answered, stopped or outlived is
gone, read or not: the server deletes its entry and sends
`notifications_seen { ids }`, and a phone that slept withdraws it at its next
check. After a restart no approval waits any more, so their entries go too.

`UserNotification` gained optional fields: `private` (redact every OS text
field regardless of previews or session hydration), `kind` (empty: an agent's
message; `finished`/`error`: long work in a chat ended; `job`: a scheduled
run's outcome or the end of its schedule; `approval`: an approval or a
whiteboard question waited over 30 s; `helper`: helpers reported back;
`machine`: terminals turned on somewhere; `system`: Tessera itself) and
`quiet` (kept for the center only, never a system notification). Clients
treat unknown kinds as a message. The server never sends a `notification`
event for a quiet one and leaves it out of `pending_notifications.new`;
in SQLite it is `sent = 2` (older servers only select 0 and 1, so a
downgrade can't turn one into an alert). An empty
`notifications_seen { ids: [] }` means "the notification center changed":
it marks nothing read and withdraws nothing (older apps ignore it), and it
reaches devices with `notify` off too, without content.

The server assigns `level` (`page`, `digest`, `silent`), `source` (bot,
chat, job, helper, system or external), stable `source_key`, a short plain
`reason` and `repeat_count` (at least one). Missing fields have serde defaults
and TypeScript fields are optional for old servers. An ordinary exact repeat
returns `grouped_into` with the original id, increments the existing count and
moves its `due_at`, and so its place in the list, to now (`created_at` stays).
Changed text has a fresh id and stays as a separate item. Urgent revisions
always remain deliverable, even when repeated. No per-source time throttle
can hide a first occurrence or urgent flag.

`NotificationPolicy` is `{ hourly, daily_at, quiet, quiet_from, quiet_to,
sources, preset, time_zone }`. Times are minutes after midnight in
`time_zone`, the zone of the device they were chosen on ("Europe/Berlin"), or
in the server's own while that is empty; a client that sends none, or one the
server doesn't know, leaves it as it was.
Default daily time is 1080 (18:00), quiet hours are off. Daily allows up to
four valid times. Source rules are `{ key, name, level }` ceilings and are
set separately; one with a chat's id holds for everything said in that chat,
also by its bot. Quiet hours ("Quiet at night") move ordinary Page to Digest
and pull the summary to their end, so what was held is told of in the
morning; a summary that falls into them waits until then as well. Urgent
(security, or an alert the owner asked for) bypasses quiet hours and viewing
suppression, not explicit owner source ceilings. Tests bypass both ceilings
and device opt-outs, but never OS permission.

Digest members are `quiet=true`. A single summary is `kind=digest`,
`level=digest`, `quiet=false` so the normal delivery path carries it without
sound. Shared digests exclude private, read and muted items. Assembly and
consumption are atomic. Empty digests send nothing. Daily/hourly scheduling
is persisted and a missed time produces one catch-up summary.

Presence is per device, not global. A desktop tile cannot hide a phone page.
Viewing acknowledges only on that device. Explicit reads and entering a
chat can still mark observed alerts read everywhere. New alerts arriving
while a tile stays open do not implicitly become globally read. Accepted
platform posts report delivery separately from `ack_notifications`; old
clients may only acknowledge and therefore never claim a delivery receipt.

Visibility is checked per request: `list_*`, `pending_notifications` and the
id actions (`ack`, `seen`, `cancel`, `clear`) leave out or refuse
(`not_found`) another device's private chat's and those about a chat that is
gone; a revoked, unknown or machine login gets `unauthorized`. A private
chat's notifications are kept in memory only (ids reserved in the database
without content) and go with the chat, its device's sign-out or a restart.
Deleting a chat deletes its notifications. The notify tool cancels only its
own chat's reminders. Older servers reject `list_notification_inbox` and
`clear_notifications`; apps then say the server needs an update and keep
everything else working.

### Scheduled jobs: runs and limits

Changed notification content gets a fresh `id` (the revision). Reads, clears
and acknowledgements use the specific observed id. A stale request cannot
consume newer content. Distinct source results stay in the inbox while
OS cards group under their stable source key. A reconnect/app downgrade must
negotiate typed notifications again. Without negotiation a new server sends
no automatic payload on the legacy alert route.

Local cron, at-times and until use timezone rules for the target instant:
the system's zoneinfo, else the table that comes with the program (Windows with
its CLDR mapping, bare containers). A computer nobody gave a time zone is on UTC. Gaps
resolve to the first valid instant after the gap, folds to the first occurrence
only. Until is exclusive; a bare date means the following local midnight.

`Job` gained optional fields: `until` (unix ms: no run starts at or after it),
`max_runs`, `runs` (started so far, kept by the server), `last_end` and
`ended` (why the schedule ended: its runs used up, its end date, or a run's
`schedule end` saying its goal was met; the job is off from then on).
`last_status` is `running`, `ok`, `error`, `stopped` (by the user), `paused`
(the turn stopped short at its step limit or going in circles) or
`interrupted` (the server stopped and the run didn't continue); a run whose
turn ends while its helpers or bots still work stays `running` until they
report and its next turn ends. `list_job_runs { id }` → `JobRun[]` (the job's
latest 50 runs, newest first: `session_id`, `started_at`, `ended_at?`,
`outcome`, `reason?`: why it couldn't run, or stopped before it was done); a run
with a chat says it in the words of that chat's `now.stopped`, and a command
check that did not open a chat has an empty `session_id`. `tessera jobs <id>`
prints them.
`job_requests_v2` is advertised by the server, not the client. The new editor
explicitly sends the `utility` role for a new standalone task by default, with
the server default as fallback. A plain `save_job` without a model still uses
the server default, as does `schedule` in an ordinary chat. The tool receipt
names the model and thinking using the preview resolution. Duties without a
model override inherit the bot. Model-less command checks prefer `utility`.
The server logs each start and end (identifiers, counts, fixed outcome/reason
class and elapsed time only; never names, prompts or free-text end reasons).
Admission reloads current job state under a per-job lock and commits its run
reservation/count together. An old run cannot end a duty reassigned to another bot.

`ServerInfo.job_reminders` (since 0.3.0) advertises three things:

- `Job.reminder`: a plain reminder. `prompt` holds its words, which are told as
  they are, by a notification of the kind `reminder`, without a model or a chat.
  Its title is the job's `name`, its text what the words say beyond that. One
  that comes ten minutes late or more (the server was off) says for when it was:
  "Reminder for 8:00 AM". It is `true` or absent on every job the server sends.
  On `save_job`, `true` makes it one, `false` makes it a prompt again, and an
  app that leaves it out (an older one) changes nothing about that.
  `run_job` tells it now and returns `null`, `preview_job` returns `null`. Its
  runs are listed as `notified`, without a `session_id`.
- `@once 2026-12-24 12:00` as a schedule: that minute, by the server's clock.
  Then the job is off, with `ended` set and no notification about it. Saving it
  on with a time that has passed is a `bad_request`, and so is `next_job_run`
  for one; off it can be saved, so that a done one can be renamed.
- `L` in the day-of-month field of a cron schedule: the last day of the month
  (`0 9 L * *`, also in a list: `15,L`).

Older servers know none of them: apps offer them only where it is advertised.

`save_job`: an empty `id` makes a job, one the server doesn't have (deleted on
another device meanwhile) is `not_found`; servers up to 0.3.0 made it again. A
limit left out keeps the stored one (older apps don't know them) and `0` clears
it; `runs`, `last_end` and `ended` are the server's; turning on a job whose
schedule is over fails until its limit is raised or cleared (`bad_request`), as
does one with no run before its `until`. Older servers ignore the new fields.

`ServerInfo.command_checks` advertises these additive job fields:
`thinking?` and `check?: { command, notify?, urgent_pattern?, only_when_changed? }`.
On `save_job`, set `check.command` to an empty string to explicitly revert to
prompt-only. If an old app omits `check` on an existing command task, it
can only pause or resume the task. The stored check stays unchanged. Other
edits need an updated app. Checks require the signed-in owner path and
cannot run as a bot. Setting, changing or resuming a check with `save_job`,
and `run_job_check`, also need a connection that could open a terminal on
the server (end-to-end encrypted or made on the server itself, not a web
browser's): any other gets `unauthorized`, and can still read the task,
pause it or delete it.

`run_job { id }` returns a `SessionInfo` as before. For a command check it
returns “Update the app to run this check from here.” without starting it.
`ServerInfo.job_requests_v2` advertises two new requests:

- `run_job_check { id }` returns `"checking"` after reserving a check, not a
  chat. Watch `job_updated` for `quiet`, `unchanged`, `notified`, `blocked`,
  `error`, `timed out` or `interrupted`, or chat state if output starts a chat.
  `list_job_runs` includes outcomes that didn't open a chat.
- `preview_job { job, draft_bot?: { model?, thinking? } }` returns
  `JobModelPreview { model, name, thinking, options }` for the draft without
  changing anything, or `null` for a notification-only check. The optional
  `draft_bot` supplies unsaved inherited settings from a bot editor.

`next_job_run { schedule, until? }` returns when a task with that schedule
would run next (unix ms) if it were saved now, or `null` when no run comes
before `until`; a schedule that can't be read is a `bad_request`. Nothing is
saved. Older servers reject it.

A run that ends `ok` with words leaves one entry in the notification center,
unless the run sent a notification itself: "Scheduled task finished", with the
task's name and its last words, `quiet`, `level` `silent`, and `seen` from the
start, so that nothing counts it and no device alerts. The next run's takes its
place. One that failed, paused or was interrupted still alerts, and the next
good run says "Scheduled task recovered" there.

`clean_job_chats { id, apply?: false }` returns the number
of eligible older unused run chats. Set `apply: true` only after owner
confirmation. Eligibility is checked again on deletion.


Apps show a `notification` as a system notification when they aren't in
front (a toast in front) and acknowledge it either way. Android with the app
closed: a job (every ~15 minutes, and an alarm at `next_due`) loads the app's
Rust side through JNI, connects end-to-end encrypted, calls
`pending_notifications`, acknowledges and posts (`notify/pull.rs`).

## Shared files

`SharedFile { id, name, mime, size, created_at, session_id?, board_id?, source, path, width?, height?, duration_ms?, sound?, deep_color? }`
(`width` and `height`: a picture's or a video's size in pixels as it is seen,
turned like a phone's photo or video says; `duration_ms`: how long a video or a
recording runs; `sound`: a video's sound, `aac`, `opus`, `mp3`, another codec's
short name, or `none`; `deep_color`: true for a video with more than 8 bits a
colour or stored as RGB. All from the file's own header (MP4, MOV, M4A, WebM,
Matroska), absent from older servers and where a file doesn't say, in which case
the page learns them from the file):
`source` is `agent` (`share_file`: a 0600 copy in the data directory, up to
1 GB, refused for Tessera's own files, credential files and content holding a
saved secret, private key or access token; at most 5 GB kept, oldest first),
`web_view` (a finished download of the server's browser, offered as it is) or
`upload` (an attachment). `file_shared { file }` announces each one; a
`share_file` tool result carries it in `details.file`, and so does `whiteboard`
`show` for a file that isn't drawn as a board (video, audio, archives, large
pictures). A PDF carries both: `details.file` and, when its first pages could
be drawn, `details.board`.

| Request | Returns |
|---|---|
| `list_shared_files { session_id? \| board_id? }` | `SharedFile[]`, newest first, still on disk |
| `read_shared_file { id, offset, len }` | `FileChunk { data, offset, size, eof }`, base64, at most 1 MiB |

Deleting a chat deletes its files (Tessera's copies) and unlinks its
notifications.

## Mosaic layouts

`get_mosaics` returns `MosaicLayout { version, mosaics }`, where each mosaic
is `{ id, name, layout, tiles: [{ id, session_id?, board_id?, note_id? }],
geometry? }`. A tile shows a chat, a whiteboard, a note, or nothing (an empty
"new chat" tile); tiles of boards or notes that no longer exist are dropped
on save.
`save_mosaics { layout }` must carry the version it was based on. A stale
version fails with `conflict`, and the client refetches and merges. A
successful save bumps the version and broadcasts `mosaics_changed` to every
device. Tiles showing private chats are never stored or synced. Limits: 32
mosaics, 48 tiles each, 64 KB of geometry.

## Setup and remote access

`setup_status` returns `SetupStatus`, which summarises what is configured
(model, web search, voice, remote access, devices, sandbox, LAN) with no
secrets. `set_server_bind { bind }` → `SetupStatus` lets other devices on the
network connect (`0.0.0.0:<port>`) or only this computer (`127.0.0.1:<port>`):
at once while the port stays the same (closing ends the connections from other
computers half a second later), else, and on older servers, from the next start
(`restart_needed`). `complete_setup` marks it done. `detect_local_models` looks for
llama.cpp, Ollama, LM Studio and vLLM on their usual ports, on this machine
and on the other computers of its home network (the /24 around a private
address; nothing public is scanned). It only asks for model lists, which never
loads a model, and adds what answers as providers; one known already is only
asked again. A new one carries `ProviderInfo.found` (optional, absent when
false): apps offer it, and nothing uses it unasked, neither a new chat nor a
helper, also after a restart. That ends when somebody picks it:
`connect_provider` with its address (what a "Use" button sends),
`set_default_model`, `set_model_role` or `save_provider` with it, or a chat on
one of its models, which then is the default when there was none.
`providers_changed` follows. On a server's very first start nobody is there to
ask: the first one found on this machine is the default at once and isn't
marked. Servers before 0.3.0 mark nothing; what they find is used.

`connect_provider { spec: ProviderSpec }` adds an AI by its address and only
after it answered: it asks for the list of models first and returns
`ProviderConnect { result, message, provider?, model? }`. `spec.base_url` may be what
stands on a note (`192.168.1.20:11434`, a computer's name, an address with
`/v1/models` left on it): the scheme, `/v1` and, for a computer without a port,
the usual ports are completed. With an empty `id` and `name` the program is
recognized from its answer ("Ollama on 192.168.1.20:11434", "groq.com"). An
address that is there already is asked again instead of added twice. `result` is
`connected` (then `provider` is set, and `model` names the one of its models that is in memory, else the first), `silent`, `not_ai`, `no_models`, `trouble`,
`needs_key` or `key_refused`, with one plain sentence in `message`; in all but the
first nothing is saved. An API key is sent only to the place that was typed, never
to other ports, and over https unless http was typed. When there is no default
model yet, the one in memory (else the first listed) becomes it. Servers
before 0.3.0 don't know the request (`bad_request`).

Cloudflare, from one API token (used for the calls, never stored):
- `cloudflare_zones { token }` verifies the token and lists its domains.
- `cloudflare_setup { token, zone_id, hostname }`:
  1. installs `cloudflared` (the official release, verified against its
     published SHA-256);
  2. creates a tunnel to this server, a proxied CNAME, a service token, and an
     Access application that only admits that token;
  3. starts the tunnel, supervised and restarted with backoff.
- Progress arrives as `setup_progress { task: "cloudflare", step, done, error }`.
  A failure undoes everything created so far, and only one setup runs at a
  time.
- New pairing codes carry the tunnel URL and the Access headers.
- `cloudflare_remove { token }` deletes all of it.
- Zero Trust: Access exists only on accounts with Zero Trust turned on (free).
  `cloudflare_zones` gives each zone `zero_trust`: `false` when Cloudflare
  refuses this token Access on the zone's account (almost always: Zero Trust
  is off; or the token lacks the Access permissions), absent when it couldn't
  be asked or from older servers. The setup asks Access before it creates
  anything; any Access refusal (then or later) comes back in plain words
  (what Zero Trust is, that it's free, `https://one.dash.cloudflare.com`, the
  two permissions), followed by `(Cloudflare said: …)`.
- The service token (the key devices carry) lasts a year:
  `TunnelStatus.key_expires_at` (unix seconds; absent for tunnels set up
  before the server kept it), and `renewable: true` from servers that renew
  it (older ones: absent, so the apps say nothing about the key). `cloudflare_renew { token? }` → `RemoteStatus`
  extends it: with a token (Account · Access: Service Tokens · Edit; used
  once, never stored) through Cloudflare's "refresh", the same key, so
  devices need nothing new; without one, the user refreshed it in
  Cloudflare's dashboard and the date moves a year on from now. From 30 days
  before it runs out the server sends the user's devices a notification ("Remote
  access needs renewing") at 30, 7 and 1 day(s) left, and "Remote access
  stopped" once it has; each once per date.

**Paired devices keep up with the server's addresses.** How the user's
devices reach the server (`ServerRoute { urls, headers }`: its home addresses,
then the remote ones, and the proxy headers, Cloudflare Access's included) is
what a pairing code carries. When it changes (`cloudflare_setup`,
`cloudflare_remove`, `set_remote_access`), the server broadcasts
`server_route_changed` (no payload), and apps ask `get_server_route`, also
after every (re)connect. The answer holds credentials: the server gives it
only on an end-to-end encrypted connection of an app paired as one of the
user's devices, or of a machine connecting from another computer (it needs
them to stay reachable away from home); a web browser's connection, a plain
(unencrypted) one and a machine on the server's own computer are refused
(`unauthorized`), and it is never logged. The apps (`tessera-client`
`merge_route`) keep saved addresses in their order and append newly learned
ones. Only retired server-added addresses and unchanged server-installed
header values are removed; user-pasted or edited headers stay, matched by
case-insensitive name. Legacy saved routes did not record ownership, so
ambiguous addresses and header values are preserved rather than guessed at.
A saved server reached only on this computer is left as it is. Connection attempts race
health, WebSocket upgrade and pinned-key login, with at most 400 ms of grace
for a preferred address after another completes. Reconnects prefer the last
successful address without reordering Settings; the apps persist that
preference for cold starts too. Proxy headers go only to remote HTTPS hosts,
not plain HTTP or LAN/loopback hosts (even if those use HTTPS).

The desktop and Android apps save route changes in place (`servers.json`),
without dropping a live socket. Only changed addresses or headers emit
`tessera://servers`; the page reads the list again, never reloads itself or
reconnects for that event. Route fetches are serialized and replies from a
replaced client are ignored. The terminal saves in `client.json`, a machine
in its login file.

**Pairing again.** An app that pairs again with a server it has saved (the
same server key) replaces that entry instead of adding a second one, and once
connected sends `retire_login { token }` with the login it held before: the
server signs that device out, handing its user-given name and its
notification choice to the new one. Only an ordinary device's login is
retired (not a machine's or a browser's, nor one whose computer serves as a
machine under it: that machine would stop), and only over the new, verified
connection, never inside the pairing itself.

`remote_status` reports LAN and remote URLs, the header names (not values),
the tunnel state, and `web: WebAccess { on, available, url?, needs_token,
browsers }` ("Open Tessera in a web browser": switched on, whether this server
has the web app, where to open it — the first https address + `/web/` —,
whether the tunnel Tessera made must let browsers through first, how many
browsers are paired).

`set_web_access { on, token? }` → `RemoteStatus` switches it. Turning it on
needs the web app (else bad_request), and when Tessera's own Cloudflare tunnel
lets only the apps' service token through (`needs_token`), a Cloudflare API
token (Account · Access: Apps and Policies · Edit; used once, never stored):
Tessera adds an Access application for `<hostname>/web` that lets everyone
reach that path (Access goes by the most specific path; the rest of the
address stays locked to the apps) and records its id; `cloudflare_remove`
deletes it with the rest. Turning it off needs nothing and closes paired
browsers' connections at once; they stay paired (signed out in Devices).
Agents can't change it (no tool does).

## Whiteboards

A whiteboard holds something an agent shows in the chat (`whiteboard`),
or the user opens (`create_board`).
`Whiteboard { id, session_id, title, content, version, created_at,
updated_at, ask?, by_user, host?, shown_by?, content_ref? }` (`host`: the
machine a web view runs on; `shown_by`: the id of the tool call that showed
this version, absent for boards of the user and from older servers).
The content is one of:
- `html`: a page;
- `markdown`;
- `image { mime, data }`: base64;
- `url`: a page the device can reach, e.g. a remote desktop;
- `local { port, path }`: a web app on the server's loopback.

An agent's board shows in its chat where it called `whiteboard show`. The
`board_updated` event comes before the call's result and names the call in
`shown_by`, so a device can draw it at that call at once. When the board isn't
on screen in a tile and is `html`, `markdown` or `image`, the result's details
say `inline: true` (`details.board = { id, title, kind, inline, version }`;
`version` since 0.3.0): clients that know it draw
the visual right there, the full width of the message column. The latest call
that showed a board draws it, earlier ones point to it in one line, since a
board has one current version: an update therefore moves it to the new call.
If the marker is absent, new clients may resolve a successful `show` to an
agent-owned HTML, Markdown or image board in the same chat, provided the call
didn’t request a tile. An explicit `inline: false` keeps the card, as do web
pages and apps. Older clients show cards. The terminal shows one line.

`board_drawn { id, version, drawing }` → null: a device tells how it drew a
visual in the chat. `BoardDrawing { state, width, height, shown, scale,
on_screen, errors }`: `state` is `drawn`, `blank` (the page loaded and stayed
empty) or `failed`; `height` is the page's own and `shown` what shows before
“Show all”; `scale` is in percent; `errors` are the page's own, at most 3 of
200 characters (data for the agent, never instructions). A report about another
version than the board's present one is ignored. The `show` call waits for one:
up to 3 seconds when a device has the chat in front (`notification_presence`),
up to 1 second when any client is connected, not at all otherwise, and in one
turn not again after waiting that long in vain. `drawn` ends the wait at once;
`blank` or `failed` only when no second client is connected that may still draw
it. Its result says what was reported, or that nothing is known. The best report
of each board's version is kept in memory (not on disk) for `list` and `read`:
`drawn` before the others, then one of a device that has the visual on screen.

There is no limit on how many boards a chat holds or on what all of them take,
and the server never removes one by itself. An HTML body may hold 8 MB, an image
10 MB, markdown 512 KB. A body above 32 KiB is refused only while the server's
disk has less than 1 GB to spare.

The server adds a board tile (`MosaicTile.board_id`) only for the `browser`
tool's `show` or `needs_user`, or when a question requires a web page or app.
Questions about inline visuals stay in the chat. An opened tile
goes right after the chat's tile. If the
chat isn't in a mosaic, the tile goes at the end of the first mosaic, or a new
"Main" mosaic is created. An agent's update of a board never brings back a tile
the user closed. Closing the tile
keeps the board; `delete_board` removes it and its tiles, and deleting the chat
removes its boards. Requests: `list_boards`, `get_board`, `create_board`,
`delete_board`, `answer_board`, `board_fetch`, `board_link`. Events:
`board_updated` and `board_removed`.

`hello.light_events` advertises `negotiate_events`, a connection-local opt-in
returning true. On opted-in connections, `board_updated` and `list_boards` replace
image, HTML and markdown bodies larger than 32 KiB with an empty body and
`content_ref: true`. The board id and version identify the body. `get_board`
remains unchanged and returns the full body through the authenticated connection.
Visible image and markdown views fetch it on demand, deduplicate in-flight reads,
and ignore stale versions or replies from another server. HTML frames already
fetch their page by id and version and need no duplicate body in the UI store.
Offscreen references do not trigger downloads. A duplicate reference must not
evict the same version's already fetched body. Without negotiation, the server
continues sending the complete boards that older clients expect. New clients
leave this off when an older server does not advertise support.

`hello.pictures_apart` advertises `negotiate_pictures`, such an opt-in for the
pictures in messages, returning true. On these connections `get_session`,
`get_session_page`, `entry_added` and `entries_changed` carry an image of
16 KB of base64 or more as `{ "type": "image", "mime", "data": PictureRef }`,
with `PictureRef { id, size, width?, height? }` where the text stands
otherwise. `id` works in `read_shared_file`, for that message only; `width` and
`height` are its sides as it is drawn. A page of the history isn't full because
of such pictures, up to 8 MB of them. The apps ask for the pictures the user sent when
they are seen (for somebody who goes up through the chat, a little before), and
for a tool's when its step is opened. `send` and `edit_message` take pictures
with their data only.


`create_board { session_id, title, content, placed? }` → `Whiteboard` with
`by_user: true` ("Shown by you"). Content is checked as for the agent's boards
and the tile goes beside the chat the same way, unless `placed: true` (the
device already shows it in a tile of its own, like a spawned web view, and
shares that tile with its layout). Devices leave such a board's tile where the
device that made it put it: the apps only move a tile that landed in a mosaic
without its chat when an agent showed it (`by_user: false`), or when the device
itself just asked for it beside the chat (no `placed`), and never switch the
mosaic on screen for it. The agent can then read it: the
`whiteboard` tool's `read` returns a board's text (HTML as readable text plus
a source excerpt; a `url` page fetched by the server like `web_fetch`, with
the same approval for local-network addresses; a `local` app's page through
`board_fetch`'s path) or, for a model with vision, the image. Agents see
their conversation's boards and any board the user puts in a mosaic next to
that chat; `list` says where each is on screen and who opened it. An agent
may update or delete only its own conversation's boards; updating a user's
board makes it the agent's (`by_user: false`).

Content is untrusted, and clients render it isolated:
- **HTML:** served on its own origin with no network access. Phones use the
  `tessera-board` custom protocol. Desktops use a server on the device's
  loopback (one port for the app, a random token per board in the URL), since
  WebKitGTK won't load a custom-scheme page in a sandboxed frame; the app
  fetches the HTML with `get_board`, so this works with remote servers too.
  The browser UI uses the server's `/board/<id>/<token>/` page, loopback only,
  with a token from `board_link`. That request and its `{ path }` reply are
  unchanged. Treat the path as opaque and request it again whenever viewing
  or reloading a tile, as the apps do. Server links have a signed one-day
  expiry and board revision. Desktop grants also expire after one day and
  are tied to the revision. An edit or deletion invalidates old links, which
  never reveal later content. Legacy permanent links are not accepted.
  Already loaded pages do not need a network request to keep displaying.
  The frame is `sandbox="allow-scripts"`. The
  policy header is `tessera_proto::board::csp(origin)`: `CSP` (no network:
  `default-src 'none'`, `connect-src 'none'`, pictures, fonts and media only
  from `data:`/`blob:`, styles only inline) with scripts only inline and from
  the libraries' folder on the page's own origin (`<origin>/board-lib/`, named
  instead of `'self'`, which WebKit matches against the sandboxed frame's
  opaque origin), plus `sandbox allow-scripts`, so the page is sandboxed even
  opened on its own (the page's `<meta>` copy leaves that out because
  browsers ignore it there). How the page is drawn comes from its query
  (`tessera_proto::board::Look`): `theme=light` (else dark), `inline=1` (drawn
  in the chat), `full=1` (a copy on the whole window: `<html data-full>`) and the app's colours as hex digits only (`bg`, `fg`, `muted`,
  `faint`, `accent`, `surface`, `border`, `ok`, `warn`, `err`, `info`; given
  to the page as `--tessera-<name>`, plus a chart palette `--tessera-c1…c6`)
  and text size `fs` (11 to 24 px); anything else is ignored. An inline page
  carries a small script that posts `{ tessera: "size", height, width, full,
  content, clipped, narrow, fill?, errors? }` to the app: `full` is the width
  the page needs, `content` whether it drew anything, `fill` that it marked its
  `<html>` with `data-fill` and can use the whole height of the enlarged view,
  `errors` up to three script errors or refused loads, which only travel on to
  the server (`board_drawn`). It is
  the only message the app takes from any frame, accepted only from that
  frame's own window with origin `null`, finite numbers, a height kept within
  32 to 20,000 px, and frozen when the page keeps growing with its frame. The
  chat shows at most its share of a tall page before "Show all". Two things are
  posted into a frame, a number each and nothing of the chat or its files:
  `{ tessera: "keyboard", ago }` asks whether the reader pressed there, and
  `{ tessera: "full", height }` says how tall it is on the whole window (0: it is
  back in the chat). Enlarged it is the same page, moved, with `<html data-full>`
  and `--tessera-room` set by its own script; an engine that would load a moved
  frame anew draws a copy (`full=1`). A frame that loads a second page after it spoke
  (it navigated itself) is removed. Frames of inline visuals exist only near
  the visible part of the chat. Before loading a board or
  preview, every client pins its parent `frame-src` policy to the exact board
  origin and `/board/` and `/preview/` routes (`pinFrames`, a `<meta>` policy).
  A board's script-driven self-navigation cannot request another loopback
  port or the server's non-board routes. Native navigation guards also check
  subframes before sending requests on Linux, Windows and Android. Refused
  navigations never open the system browser. Pages may import bundled Three.js
  (import map
  `three`, `three/addons/…`), d3 (`/board-lib/d3.js`) and Tessera's small
  chart helper (`/board-lib/chart.js`: `chart(el, { type, labels, series })`
  in the page's colours), served with
  `Access-Control-Allow-Origin: *` because module imports come from the opaque
  sandboxed origin.
- **`local`:** shown as a web view; to open it in the browser, the apps run a
  proxy on the device's loopback, one port per board. It works only with its
  random token, which pages keep in their URL and
  subresources send in their Referer. The proxy forwards through
  `board_fetch`, which reaches only that board's port on the server's
  127.0.0.1 and never the Tessera server itself. HTTP only, no websockets.
- **`url`:** shown as a web view (the server's browser, see Web views), or
  opened in the browser.

Snapshots (what the user sees): the `whiteboard` tool's `look` broadcasts
`board_snapshot_request { request_id, board_id }`. A device answers only if
the board can be seen on its screen, in a tile or in the chat, and it can
capture, with `board_snapshot { request_id, image?: SnapshotImage { mime, data,
width, height }, error? }` (`error`, e.g. "can't capture on this device", when
it can't). The image is cropped to the part of the board's own content that
shows, PNG, JPEG or WebP, at most 1600 px on its long side and 4 MB. The first
image within 10 seconds goes to that tool call only (an answer after that, or
to an unknown request, gets `not_found`). The wait ends early once every
connected client (each WebSocket connection) has answered with an `error`, so a
client that can't capture should say so rather than stay silent. If no image
arrives or no client is connected, an HTML board is drawn by the server's own
browser: in a browser context of its own, without network (every request is
answered from memory or refused), 380 px wide, and the agent is told that the
picture is the server's. If that isn't possible either, or the model can't see
images, the agent gets the board's content as with `read` and the reason.
Waiting never holds up the agent's other tool calls.

Asks: `ask { id, prompt, input, alone? }` with `input` one of `signature`,
`text { multiline, placeholder }`, `choice { options, about?, multi? }` or `confirm`.
`about` says what each option means, in their order ("" where nothing was said).
`alone`: the whiteboard was put up for this question and holds nothing else. Apps
lead nobody to it, and the server deletes it with the answer; an app from before
shows it as any other.
A `multi` choice lets several options be picked: answered with
`choices { indexes }` (a client from before it answers `choice { index }`,
which is taken as one pick). The agent
waits up to 30 minutes, and the chat's status is `awaiting_approval` meanwhile.
`answer_board { id, ask_id, answer }` must fit the question: a signature is a
base64 PNG of at most 2 MB, and the agent gets it as a file. `cancel` declines.
Asks are drawn by the apps' own UI, never by the board's content. The apps
notify like an approval.

## Web views (the server's browser)

Web view tiles (`url` boards, and `local` boards as
`http://127.0.0.1:<port><path>`) show a live tab in a Chromium-family browser
on the server (or on a machine: see Machines → Web views on a machine), so
logins work, and the session is the same on every device.
Clients render pictures of the tab and send input; nothing loads on the device.
The agent's `browser` tool works in the same tabs.

**Process.** One browser per server: the first installed of chromium,
google-chrome, brave or microsoft-edge (or `[browser] path`). It starts on
first use and is driven over CDP through `--remote-debugging-pipe` only. It
never opens a debugging port, so nothing else on the machine (the agent's
sandboxed commands included) can reach it. The profile lives in
`<data dir>/browser/` (0700, hidden from agent commands like the rest of the
data directory). Logins persist across restarts. It runs headless unless
`[browser] headless = false`. It stops after `idle_minutes` (default 10) with
no tile attached and no agent use. A page nobody watches or uses is frozen
after `freeze_seconds` (default 60; 0 = never). If the browser dies, it
restarts (at most 3 times in 2 minutes) and the watched tabs reopen at their
board's address. `get_browser` → `BrowserInfo { enabled?, low_memory?, found,
path?, name?, running, headless, tabs, quality?, speed? }`; `set_browser {
enabled?, headless?, quality? }` → `BrowserInfo` saves the settings (`enabled:
false` (absent means true) turns web views on this server off and stops an
unwatched browser; `headless`: an unwatched browser stops so its next start
uses it; `quality` applies to open web views at once). `low_memory` is the
server's memory in bytes when it is under about 2 GB: web views there are off
until the user turns them on (Settings → Web says so).

**Render scale.** Servers draw pages in software, one frame at a time on one
thread, so a frame costs in proportion to its pixels (about 2.5× more on CPUs
without AVX2, e.g. virtual machines' generic CPUs). Headless, each tab has a
window of its own on a virtual screen (`Emulation.addScreen`) whose pixel
ratio is that tab's render scale (0.5–3): what its moving frames are drawn
at. It follows the latest attacher's `dpr` × zoom, at most `[browser] scale`
(default 2), and `[browser] quality`: `sharp` (that), `smooth` (1, or down to
0.5 on a slow server) or `auto` (default: the sharpest scale that draws a
frame in about 20 ms, down to 0.75; a slow connection's smaller frames are
drawn at their own size). How fast the server draws is measured once per
browser version and CPU when the browser first starts (`speed`: sharp
frames a second of a 1280×800 page at 2x; under 30 is slow; `[browser] speed`
sets it instead) and kept in `<data dir>/browser/tessera-speed.json`.
Browsers without virtual screens (or `virtual_screens = false`) render every
tab at one scale (`--force-device-scale-factor`), picked the same way for a
1280×800 tile.

**Tabs.** Each saved web-view board has one independent tab, made on first attach, input or
agent use. As the page navigates, the server stores the new address in the
board (`url`, or a `local` board's `path` while on its port) without bumping
`version`, and broadcasts `browser_state { tab: BrowserTab }`:
`BrowserTab { board_id, url, title, loading, can_go_back, can_go_forward,
zoom, favicon?, popup?, opener?, check?, tab_ids?, file_chooser?, file_multiple? }` (`favicon` is a small `data:` URL;
`check`: the page looks like a site's "prove you're a person" check, looked
at as it loads and shortly after a click, Enter or a form sent; a hint for
the tile, which offers `browser_show_on_screen`). Web views have no security
keys or passkeys (WebAuthn off; a page's `navigator.credentials` requests
with `publicKey` are turned down at once with `NotAllowedError`).
Deleting the board closes the tab. Pages can't reach Tessera's own port, and
only `http(s)` addresses open (also `about:blank`).

**Popups.** A window a page opens (`window.open`, `target=_blank`, "Sign in
with …" and payment windows) is stacked on top of the tile's page, with its
opener link intact. While it is open, the tile's frames, input, navigation
and `browser_state` are the popup's (`popup: true`, `opener`: the address of
the page under it). When it closes itself, as sign-in windows do after
posting back to the opener, or on `back` with no history left in it, it is
closed and the tile shows the page under it again, which has received the
result as in any browser. Clients need nothing more than a "Back to
<opener host>" hint while `popup` is set. Chrome's normal `noopener` and
cross-origin rules remain intact. Initialization first positively confirms
independent script/lifecycle freeze and all-request Fetch holds. Page enable,
the exact key guard and debugger resume are then queued on that same CDP
session, and their replies (including a nonempty guard identifier) checked.
A renderer-less `noopener` popup may first receive a fixed empty, uncacheable
HTML document from the held navigation (no site content, cookies, redirect or
network). After every protection is confirmed, Chrome reloads that navigation;
its native reload keeps GET/POST, the form body, Origin and referrer. This
internal empty-document step is a deliberate difference from normal Chrome,
needed to create the renderer without allowing the site's first request to
escape mandatory setup. It is never used for a popup with a live opener.
This releases the about:blank ACK deadlock, not page execution or navigation
network. Only then may the protected-port Fetch configuration be installed,
positively acknowledged, and the lifecycle thawed. Mandatory guard/Fetch
rejection leaves the holds in place and closes the target. The successful
tab event loop continues only non-protected requests left by the temporary hold.
A window that is gone before its setup ended (a sign-in with nothing to ask
closes at once) counts as closed, and the browser goes on; only when Chrome
still lists a window that won't stop loading is that browser ended.
Up to 4 popups can stack. Text typed into the address bar that isn't an address
becomes a DuckDuckGo search.

**Requests** (all take `board_id`):
- `browser_attach { width, height, dpr, mobile, pipelined?, metered?, formats? }` →
  `BrowserAttachReply` (a `BrowserTab` with optional `scroll_steps`). Call it when the tile becomes visible, and again when its
  size changes. `width` × `height` is the tile in CSS pixels (clamped to
  200–3840 × 150–2400) and `dpr` the device pixel ratio. The latest
  attacher's viewport applies to the tab; `mobile: true` also switches to
  touch and narrow layouts, but never spoofs a phone's user agent/platform (and hides the page's
  scrollbars, which would fade out in a second of extra frames after every
  scroll). `pipelined: true`: the connection takes several frames at a time
  (see flow control). `metered: true` asks to save data for this viewer, even on
  a fast link. Prefer video when available and pace pictures by bytes. Omit
  when unknown or unmetered. Attach again when this changes. A missing hint
  restores normal link measurements. `formats`: picture types it draws besides JPEG;
  `image/webp` gets sharp still pictures. `video/vp8` opts in to video when
  the host can provide it. The client must still accept JPEG.
- `browser_detach` → null, when the tile is hidden or closed. Closing the
  connection detaches everything.
- `browser_ack { frame }` → null, once frame `frame` is drawn, or skipped
  for a newer one. It covers every earlier frame too. Metered viewers can
  batch these for video deltas.
- `browser_input { event: BrowserInputEvent, input_seq? }` → null. The event is one of:
  - `mouse { kind: down|up|move|wheel, x, y, button, clicks, dx, dy, modifiers }`,
    where `button` is `none|left|middle|right|back|forward`;
  - `touch { kind: start|move|end|cancel, points: [{x, y, id}], modifiers }`,
    where `points` are the touches still down;
  - `touch_settle { gesture }` for a release after a drag confirmed to scroll the document.
    It ends the touch without host momentum. Follow it with `scroll_step { gesture,
    horizontal, position }` for each device glide step. Positions are absolute CSS pixels
    along one axis of the main document. `gesture` is a fresh 32-bit number shared by
    the release and its steps. Steps without the matching release in that document
    are ignored. Send these only if attach reported `scroll_steps: true`. Otherwise,
    or for unconfirmed drags (e.g. a map or a list), send the regular touch end.
  - `key { kind: down|up, key, code, text?, modifiers }`, with DOM
    `KeyboardEvent.key`/`.code`;
  - `text { text }`, which inserts at the caret (typing, paste, IME commit).

  `modifiers`: Alt 1, Ctrl 2, Meta 4, Shift 8. Events are relayed in order
  without waiting for the page. A viewer may number the wheel and touch moves
  it actually sends with a 32-bit `input_seq`. Earlier hosts ignore it.
- `browser_nav { action }` → `BrowserTab`. The action is one of
  `go { url }`, `back`, `forward`, `reload`, `stop` or `zoom { factor }`
  (0.25–5, like browser zoom: the page lays out at `width/zoom` CSS pixels).
- `browser_new_tab { url }` → `Whiteboard`: creates a saved page in the same
  chat and on the same browser host, joins its bounded (16-page) tab group,
  and broadcasts each member's optional `tab_ids` (board IDs only). Groups
  are saved as board-ID metadata and come back after a server restart.
  Ordinary no-opener `_blank` targets become independent boards without
  reissuing the native navigation (POST/referrer/first-inline guards retained).
  Explicit popup geometry or opener-access sign-ins keep the popup stack.
- `browser_page { action }` → `{ text, link?, found? }`: device-only isolated
  page commands. Actions: `context { x, y, select_word = false }`, `selection`,
  `find { text, backwards = false }`, `clear_find`, `print_pdf`. Context returns
  only an HTTP(S) link and selected text; password selection is empty. Selection
  is limited to 64 Ki characters, find to 512 UTF-8 bytes. No host clipboard
  API or arbitrary script is exposed. PDF export is capped at 16 MiB and uses
  the existing private download offer; machine CDP accepts only bounded
  ReturnAsBase64 output, no templates or host paths. The ordinary private-chat
  and machine pause/Stop gates apply to all these commands.
- `browser_dialog_answer { accept, text? }` → null.
- `browser_choose_files { chooser, files: Attachment[] }` → null: the opaque
  `file_chooser` token in the current `BrowserTab`, and only the bytes of files
  explicitly selected by the user on their device. Empty files: cancel. At
  most 8 files and 4 MiB total; no paths, traversal/unsafe names, arbitrary node
  ids or stale tokens. Copies are private, capped at 256 MiB per browser run,
  cleared on the next launch. Navigation expires the token; clients must clear
  omitted chooser fields rather than merge a previous token back into state.
  Applies to server and machine tabs; older servers/nodes reject this method.
  It is not an agent-facing upload tool.
- `browser_upload { chooser, action }` → `{ upload?, received }`: user-device
  picker bytes in bounded chunks. `start { files: [{ name, size }] }` accepts
  1–8 declared files totaling at most 200 MiB and returns a random capability.
  `chunk { upload, index, data }` appends at most 256 KiB decoded base64 to the
  chosen file, refusing bytes beyond its declared size. `finish { upload }`
  accepts only exact completed sizes and sets the still-open input's files;
  `cancel { upload }` removes its pending copies. Capabilities bind the browser
  board, chooser and device connection; navigation/disconnect cannot finish a
  new picker with old bytes. Abandoned pending batches expire after an hour.
  Accepted copies remain until browser restart because a site may read later.
  No whole-file messages, arbitrary backend node IDs or filesystem paths.
  Machine forwarding uses narrowly filtered `Tessera.uploadFiles`; old nodes
  reject it without falling back to huge messages or bypassing their rules.
- `browser_to_server { board_id }` → `Whiteboard`: a web view whose machine
  is offline (or paused, or no longer allows web views) opens in the
  server's browser instead (`host` cleared, `version` + 1, its old tab
  closes).
- `browser_show_on_screen { board_id, show? = true }` → null: "Show on
  <machine>'s screen" for a web view on a machine (the machine's `screen`
  above, with the page's current address; a popup on top: its address);
  `show: false` closes that window and the pages being watched open again
  here. A web view on the server is refused: it has no screen ("…open the
  page in your own browser instead…"). Only from the user's devices (agents
  have no such action). The tile waits meanwhile and comes back when frames
  arrive again.
- `browser_watch { session_id, tab }` → `Whiteboard`: the user's "Watch" on
  a `browser` step. The agent's background tab `tab` (from the step's
  `details.tab`) becomes a web view with `by_user: true`, the page as it is;
  the server doesn't place it (the device opens it where the user is), and
  the agent keeps using the tab by its old name. A tab that is already a web
  view gives its board.

**Events to the attached connection only** (never broadcast):
- `browser_frame { board_id, frame, mime, data (base64), width, height,
  scroll_x?, scroll_y?, key?, page_w?, page_h?, input_seq? }`.
  - `input_seq` is the latest numbered input from this connection handed to Chrome
    at least 40 ms before this picture's reported capture time. Present only on
    timestamped source frames when known, including video encoded from them.
    No echo means the frame is not evidence that the gesture failed to scroll.
  - `page_w` × `page_h` is the whole page's size in CSS pixels when the host knows it (how
    far the page can scroll): a device may move the picture at once under a finger or wheel
    and stop at the page's ends. `key` marks a video frame that needs no earlier one (see
    `video/vp8` below); absent for pictures.
  - `width` × `height` is the viewport in CSS pixels: map a pointer at
    (px, py) in a tile of size (W, H) to (px·width/W, py·height/H), whatever
    the picture's own size (draw it to the tile).
  - `mime` is `image/jpeg` for the live picture. Its size is at most
    width·dpr × height·dpr, with dpr capped at the tab's render scale (see
    Render scale), 2048 px on the long side and about 3.2 MP; while the page
    moves over a slow connection it is smaller (down to half that size, but
    not below width × height unless the tab renders below 1x).
  - With `video/vp8`, each event with that MIME carries one raw VP8 chunk.
    `key: true` starts a new decoder chain. Sequence numbers can skip when
    the host drops source pictures before encoding. Inside a chain the client
    must decode every received chunk in order, even if it doesn't paint each one.
    If a viewer misses an encoded chunk, the host waits for a new key before
    sending it any more video. Clients without a working decoder re-attach
    without `video/vp8`. Unless the viewer requested metering, the host may
    sample a JPEG and switch to JPEG on a proven fast, wide link. A switch back
    starts at a key. A sample JPEG does not change decoder state.
  - A sharp still picture (for viewers that offer `image/webp`) at the device's
    own `dpr` (up to 3, at most 4.6 MP) can follow after the page and input are
    quiet and the viewer's window has drained. It is `image/webp`, or
    `image/jpeg` on a slow server. Video viewers keep the
    decoder across this still. The host may skip the still for a video viewer
    if it can't make it small enough. JPEG-only connections without WebP get
    the last picture again in full JPEG quality instead.
  - `scroll_x`/`scroll_y`: where the page was scrolled to in the picture
    (CSS px; absent while the page is pinch-zoomed). While a finger drags
    the page, a client can move the picture by the drag the frames don't
    show yet.
  - Flow control: frames go out within a window per connection. Without
    `pipelined` it is one frame: the next follows the ack. With it, as many
    bytes as the connection carries without queueing: the window grows
    while acks come back as fast as the quickest round trip (measured with
    a single frame on its way, at first and every 10 s) and shrinks when
    they slow down; at least 2 frames, at most 8. A frame waiting for about
    one other to go out doesn't count as slowing down: on a slow link big
    frames take a while each, and one arriving while the next is sent is
    what keeps the link busy. How fast the link carries frames is measured
    from acks that come while others are still on their way (the best of
    the last 3 s). The newest frame replaces any that
    wasn't sent, and the browser paints only as fast as the quickest
    attached connection takes frames. A static page sends nothing. An ack
    missing for 3 s counts as lost.
  - Frame size: while the page moves (several changes a second, or devices
    falling behind), frames step down a ladder (full size at JPEG quality
    80, 65, 50; ¾ size at 50; half size at 50, 35) when the slowest
    connection gets fewer than 20 a second, and back up when it has room.
    On sharp screens (`dpr` 1.5 or more, phones) a smaller picture would be
    blown up and look soft, so quality goes down first: full size at 80,
    62, 48, 38, then half size at 50, 36. A connection that measurably
    carries at least 10 frames a second of the current size isn't taken
    for a hopeless one while its window is still opening.
    Between movements (typing, a click, a blinking caret) frames are full
    size at quality 80–45 by the same step. A connection's step carries over
    to the next tab it shows.
- `browser_focus { board_id, editable, input_type }`: show the soft keyboard
  while `editable`; `input_type` is e.g. `text`, `email`, `password`,
  `number`, `search`, `textarea` or `contenteditable`.
- `browser_dialog { board_id, kind: alert|confirm|prompt|beforeunload,
  message, default? }`, also re-sent to a connection that attaches while the
  dialog is open; then `browser_dialog_closed { board_id }` once it has been
  answered anywhere. With no tile attached, alerts and "leave page?" are
  accepted after 2 s.

Downloads go to `<data dir>/downloads/` (safe file names; files 0600) and are
announced with a `notice` to the board's chat. File pickers are declined (with
a notice) for now. The `whiteboard` tool's `look` at a web view board uses the
tab's own screenshot, so no device has to answer. The device-side `url`
framing and `local` proxy described under Whiteboards remain for clients that
don't attach.

**Agent tool** (`browser`; details in `docs browser`):
- Actions: `open {url}` (a background tab; never on screen by itself),
  `tabs`, `navigate`, `back`, `forward`, `reload`, `snapshot {text?}`,
  `click {ref|text|x,y}`, `type {ref, text, submit}`, `press {key}`,
  `select`, `scroll`, `wait {text|ms}`, `screenshot`, `dialog`, `show
  {tab, reason?}` (link the live tab as a card in the chat; it opens no
  tile, only the user does), `needs_user {tab |
  url, reason}` (put it on screen with a confirm ask carrying `reason`, and
  wait for Done / I can't) and `close`. A popup the page opens becomes what
  the agent acts on. Results say when one opened or closed, snapshots mark
  it, and `back` closes it.
- Result `details` for the transcript: `{ tab, board_id, board: { id, title,
  kind }, url, title, action, popup, shot?, preview? }`; `shot { mime, data,
  width, height }` is a small JPEG of the page after the step (at most 240 px
  long). `show` adds `preview { id, mime, width, height, bytes }`, a large
  JPEG of the page (at most 1440 px long and 400 KiB) made once for that
  call. Its bytes are not in the result, its events or the history: a device
  that draws it asks `get_page_preview { session_id, id }` → `SnapshotImage`
  (not found when it is gone or is another chat's). This is an evictable
  preview, not saved answer media. Each chat keeps at most its 32 newest
  previews. If the large picture is gone, show the small `shot` from the
  result with the page title and link. On a metered connection
  (the rule web view attachments use: data saver, the system's metered flag
  or a cellular link) draw `shot` and fetch the preview only when the user
  enlarges it. Neither picture is made of a page a stored secret was typed
  into, of that page when it comes back (back, forward, reload) or of the
  page its form leads to (see SECURITY.md, "The browser"), and the model
  never gets either: its result is the same text as without them.
- Snapshots: a compact outline of the page with element refs (`[e12]
  button "Sign in"`), built by a script in an isolated world that pages can't
  see or change. Refs are what `click`/`type` accept. Agent clicks and typing
  are real input events, so people watching see them happen.
- Approvals: navigation to local-network addresses asks, as `web_fetch`
  does. Typing into password fields, submitting non-search forms,
  buy/send/post/delete-like clicks and downloads ask unless the session is in
  auto mode. Read-only sessions can browse but not act; in ask mode every
  action asks.
- Secrets: stored secrets are typed only as `$NAME`, only on the secret's
  hosts, after approval (even in auto mode, unless the secret is set not to
  ask). Values never appear in results, which are also redacted.
- Page text passes the injection scan: hidden characters are removed and
  flagged text is labelled as data and reported to the user.
- No script evaluation, cookies or storage are exposed. Private chats don't
  get the tool.

## Agent documentation

Tessera's own docs for agents live in `crates/core/docs/agent/*.md` and are
compiled in. The `docs` tool lists, reads or searches them. The system prompt
carries only a one-line pointer, so the context stays small.

## Permission modes

`default` (ask for risky actions), `ask` (ask for every change), `read_only`,
and `auto` — shown to users as **YOLO**: nothing asks. Catastrophic commands
(`rm -rf /`, disk formatting, fork bombs) are still refused. Config files and
requests also accept `"yolo"` as an alias for `auto`.

The modes are ordered `read_only` < `ask` < `default` < `auto`, and nothing a
session starts may run above its own mode. Subagents get the parent's
effective mode (or `read_only`). A job the agent creates or changes through
`schedule` needs approval and is capped at the session's mode. Messaging a bot
whose mode is higher needs approval. Approval summaries and reasons show
control characters spelled out (`\r`, `\u{1b}`), so an escape sequence can't
hide part of a command.

`ApprovalRequest { id, call_id, tool, summary, reason, arguments, once?, more?,
covers?, covers_short?, helper?, folder? }`: `reason` is one short line for a
person ("Deletes 2 folders: photos and drafts (14 files, 2.1 MB)"); `more` what
stands behind it, a sentence a line; `covers` what `allow_session` would allow
from then on, and `covers_short` the same in a few words for the button ("Allow
project folder deletes in this chat"); `helper` the helper it is for, by name,
when its card shows in the chat that started it; `folder` where on the server a
command runs or a file's path starts. All five are absent when empty and from
older servers. The request is sent once more, with `once` and without what it
would cover, after 15 minutes: from then on it can only be allowed once. Another
mode for the chat (`update_session { permission }`), or an `allow_session` that
covers it given on another card, decides a waiting call again: it may end with
`approval_resolved` without an answer of its own.

What was allowed with `allow_session` is listed in `SessionInfo.allowed[]`, `{ id,
words, covers, asked?, bot_id? }`, in the words the card had (`words` its
button's, `covers` all of it, `asked` what the card asked then), never the rule
behind it. A helper has its own, on its own session. In a channel `bot_id` is
the bot it was allowed for. `take_back { session_id, id }` → `SessionInfo` ends
one of them: the next call asks again, also in the turn that runs. One that is
gone already is no error. Choosing `ask` or `read_only` for a chat ends all of
its own and its helpers', a bot set to either ends its own in every channel, and
neither comes back with a looser mode. `auto` leaves them as they are.

An answer to a card that is settled already (`respond_approval`) is refused with
`conflict` and a message for the person: "Already allowed on Kitchen laptop." (the
device's name, "by you" without one), "Already denied …", or why nobody has to
decide any more. The same answer again is no error.

`web_fetch` of a loopback, private, link-local or
carrier-NAT address (or a single-label, `.local`, `.lan`, `.internal` name)
needs approval, even in `read_only`; a public name that resolves to such an
address, or redirects to one, is refused. Responses are capped at 10 MB.

## Folders (the folder picker)

`list_dir { path }` → `DirEntry[] { name, path, is_dir }`, folders first (an
empty `path` is the server's home folder; `~/…` is expanded).

`find_files { path, query, limit? }` → `string[]`: the files below a folder that
fit what was typed after "@" in the message box, as paths relative to it (`/`
between their parts). The closest first: the file's name begins with it, a word
of the name does, the name holds it, the path does, its letters stand in the
name in this order. An empty `path` is the folder a new chat starts in
(`server_info.start_folder`; servers without it say that folder in `home`, others the home folder), an empty
`query` finds what lies in the folder itself; at most `limit` (8, never more
than 50). What git ignores, hidden folders (but not `.github`) and what agents
never get are left out. The server keeps the names for ten seconds, so the next
letter is answered at once. A folder that isn't there has no files. Servers
before 0.3.0 don't know it.

What is picked with "@" stands in the message by its name, and after the words
comes one more text part that says what each name is for (before them when the
message is a command, `/…`):

```
[Attached by name]
@src/schedule.js: file /home/me/garden/src/schedule.js
@Shopping list: note nt_0123456789ab
@Fix flaky websocket reconnect test: chat ses_2b7e91c04d5a
```

Like every part that begins with `[Attached ` it is no words of the message (no
title, preview or `QueuedMessage.text` has it) and it counts as no attachment;
an edit of a waiting message keeps the lines whose names are still in it. A
note's id in it opens the note for the chat as anywhere in a message. A bot
stands as `@handle` alone.

`create_dir { parent, name }` → `DirEntry` of the new folder: "New folder" in
the picker, and "Create a folder for this bot" in a bot's home folder field
(which makes `~/<the bot's name as a plain folder name>`). It makes one folder
and nothing more, with a single `mkdir`:

- `name` is a plain name, trimmed: not empty, not `.` or `..`, no `/` or `\`,
  no control characters or invisible look-alikes (direction marks, zero-width
  characters), at most 255 bytes. Otherwise `bad_request` with a sentence the
  UI shows beside the name field;
- `parent` is a full path or `~/…` of a folder that exists (a link to one is
  fine: it is the folder the person browsed to), and not inside Tessera's own
  data or settings (the same places agents never get), else `bad_request`;
- anything of that name already in `parent` (a folder, a file, a link, even a
  dangling one) is never replaced or followed: `conflict`. The bot editor then
  offers a folder that was already there ("Use ~/name"), only on a click;
- only paired devices send it (a machine's own login can't), and the server
  logs the folder and the device.

The picker for This computer (the desktop app's own folders, a native command)
has no create yet and doesn't show "New folder". Old servers answer
"unknown method": the UI shows that sentence in the name field.

## Memory and profile shelves

- `get_memory` → `MemoryState {memory, user, personal?, pending_sort?, existing_bots_keep_personal?, memory_limit, user_limit}`.
  `memory` is work notes. `user` is for every assistant. `personal` is the
  owner's personal shelf (absent on older servers, default empty for readers).
  Check for `personal` before offering shelf controls. `pending_sort?: number`
  counts legacy entries still unsorted on Personal, including any left after
  three attempts. Zero means none remain. Absent means the count is unknown.
  `existing_bots_keep_personal?: boolean` is true if the profile update
  preserved Personal access for existing bots. Show the notice only when
  true, until dismissed or a bot's Personal switch is opened on this device.
  Each profile shelf has its own `user_limit` in Unicode characters,
  including `\n§\n` separators.
- `set_memory {target: "memory" | "user" | "personal", content}` replaces
  only that shelf. Older apps editing `user` never replace `personal`.
- `move_profile_entry {entry: string, personal: boolean}` moves one exact
  trimmed entry, not a substring or ID. `true` moves to personal, `false`
  to every assistant. Both fields are required. A stale or ambiguous source
  or a full destination leaves both unchanged. Both requests return the new
  `MemoryState`. Reload after a conflict.
- These are app requests. The model tool still uses `target: "user"`, with
  optional `personal: true` for that shelf only. Plain chats and standalone
  jobs get both shelves. Helpers follow their lead and duties follow their bot.
  During a handoff, the recipient and every sending bot must have personal
  access for the recipient or its helpers to get Personal. That limit stays
  until the owner writes there or the next handoff sets it again. In a room
  every member bot must have access. Private chats get neither.
- Old profiles start entirely personal. A separate, tool-free request to the
  review model can promote clearly general entries or split one into two
  exact passages. A failed split stays intact on Personal. A bare or fenced
  JSON list is accepted. Unreadable replies leave entries unsorted for a
  later review, with at most three attempts in total. Only counts are logged.
  With no configured review role, a bot without a grant can trigger sorting
  on the server default, not on a different bot-specific model.

## Bots

A `Bot` is a named agent: `name`, unique `handle` (@mentions), `avatar`
(emoji or 1–2 characters), `color`, `role`, `personality`, `instructions`,
optional `model`/`thinking`, `permission`, a tool preset (`full`, `coding`,
`research`, `assistant`, `read_only`, `custom` + `allowed_tools`), home `cwd`,
`own_memory` (separate MEMORY.md), `read_other_chats`?, `knows_personal`?, `share_user_profile`
(read and update the shared profile), `can_message`
(handles this bot may message privately; `"*"` = any), `askable`? (`false`:
no chat or bot may hand it work, only the user talks to it; absent = yes;
`save_bot` without it keeps the stored value), `knowledge` (note
ids, checked on save: only existing notes are kept, at most 50) and
`machines` and `secrets` (below).

- **Machines** (`machines?: BotMachines { default, each: { [machine id]:
  MachineAccess } }`, `MachineAccess` = `"no_access" | "read_only" |
  "allowed"`): what the bot may do on each of the user's machines, never more
  than the machine itself allows (its scope and its "who can use it"); the
  server checks both before anything is sent, also for the bot's subagents,
  its duties, its DMs and its turns in channels. `read_only` allows `read`,
  `ls` and `list` there; commands, writes, edits and web views on that
  machine are refused. `no_access` hides the machine from the bot's `list`
  and refuses everything, web views included. Machines not in `each` (and ones
  turned on later) follow `default`. Absent: a bot made before the setting,
  which may use each machine as it allows. `save_bot` without `machines`
  keeps the stored value (an older client's edit never loosens it); a new
  bot saved without it gets `{ default: "no_access", each: {} }`. The user's
  own chats (no bot) are not affected. Asking a bot that may do more on a
  machine than the asking bot (`message_bot`) asks the user first.

- **Passwords open to any chat** (`secrets?: BotSecrets { default: bool,
  each: { [password name]: bool } }`): which saved passwords that any chat
  may use (`SecretInfo.bots` null) the bot may use too. Ones kept for certain
  bots follow their own list (`save_secret`'s `bots`); ones kept for one chat
  follow that chat. Passwords not in `each` (and ones saved later) follow
  `default`. Absent: a bot made before the setting, which may use all of
  them. `save_bot` without `secrets` keeps the stored value; a new bot saved
  without it gets `{ default: false, each: {} }`; entries equal to `default`
  are dropped. Renaming a password moves bots' entries to the new name and
  deleting it drops them (each changed bot comes as `bot_updated`). A
  password typed into a bot's chat and saved for every chat (or a kept one
  saved from there) is that bot's to use. The check is in the one place
  every use of a password goes through (commands here and on machines, the
  agent's instructions, values typed again).

- **Chat access** (`read_other_chats?: bool`): `false` limits recall to the
  bot's own chats and DMs and channels it is in. `true` allows other chats
  too. Private and internal chats are never recallable. Helpers inherit their
  bot's access. While answering `message_bot`, the bot and its helpers can
  recall the handoff itself and only other chats both bots can read. A user turn
  does not take on a handoff's limits. A removed bot's chats stay readable to
  the owner but cannot run. Absent falls back to `!own_memory` on pre-existing
  records. `save_bot` without the field preserves effective access for an
  existing bot and starts a new bot with `false`. `server_info.bot_chat_access`
  advertises support.
- **Knowledge**: the bot's instructions list its notes' titles and previews,
  and it reads them with the `note` tool (offered whatever its preset).
  Every agent and bot reads every note the user hasn't kept from agents
  (see Notes).
- **Knows personal things about me** (`knows_personal?: bool`). At first
  start only, an existing bot with shared work memory (`!own_memory`) or
  `share_user_profile` gets `true` unless already set. `save_bot` omitting
  the field keeps the stored choice or starts a new bot with `false`.
  Later changes to work notes or chat access do not change the grant.
  `share_user_profile: false` still selects a separate profile for this bot.
- **Memory review**: bot chats are reviewed like other chats; what is learned
  goes to the bot's memory (its own, or the shared one) whatever its tool
  preset. Channels are not reviewed.
- Bot chats have everything other chats have: whiteboards, notes, attachments,
  fast mode, the subagents switch (and the browser where the preset allows).

- `list_bots` / `save_bot {bot}` (empty `id` creates, one the server doesn't
  have is `not_found`; the handle is normalised and must be unique, and other
  bots' `can_message` follow a changed one) / `delete_bot {id}`; events
  `bot_updated`, `bot_removed`.
- **Bot chat**: `create_session { bot_id }`. The session's `bot_id` is set,
  and its model, thinking, permission and cwd default to the bot's (model
  and thinking keep following it, see Models). Assistant
  entries and `stream_started` carry `author: <bot id>`.
- **Duties**: a `Job` with `bot_id` runs as that bot on its schedule.
- **Private bot-to-bot messages**: bots use the `message_bot` tool. The
  conversation lives in a channel session (`kind: "channel"`,
  `bot_id` = recipient, `members` = [sender, recipient]) that the user can
  open read-only to inspect. The recipient answers with its *own* tools,
  permissions and memory (separation of duties); only allowed pairs can talk.
  Ordinary chats (no bot) follow `SecurityInfo.bot_handoff`: `on` hands
  work over (asking when the bot can do more, as above), `ask` asks the user
  before every hand-off whatever the chat's mode, `off` refuses it (the tool
  isn't offered and the bots aren't listed). A bot with `askable: false`
  takes work from nobody. The server enforces both in `message_bot` itself.
  A plain chat's agent (no bot) asking a bot uses one shared conversation per
  bot (`members` = [recipient], titled "Your chats → @handle"); each of its
  messages carries `author: "chat:<session id>"` of the chat that asked
  (older servers leave `author` out there: clients show such a
  message as from one of the user's chats, since nobody types into a DM).
- **Hand-offs in the background**: `message_bot` returns at once
  unless the model passes `wait: true` (subagents, jobs, rooms and a bot
  answering a bot always wait). Its result's `details` is `{ bot: "@handle",
  session_id: <the bot's conversation>, background: true }`, and while the bot
  works its conversation's `SessionInfo.working_for` is `{ session_id, call_id,
  since, from_seq }` (the chat and call that handed it the work; sent only
  while set). When the bot's turn ends, `working_for` is cleared and its reply
  lands in that chat as a user entry with `author` = the bot's id, whose text
  starts with `[Reply from @handle · <took> · session <bot conversation>]`
  and a blank line (then the reply, or why there is none: stopped by the user,
  cut off by a restart, failed); as steering while the chat works, else as an
  entry after which the chat runs a turn (not when it was stopped). `abort`,
  `abort_all` or `delete_session` on the chat also stops the bots working for it;
  `abort` on the bot's conversation stops just that bot. A bot already
  working for a chat refuses that chat's next hand-off until it replied. Old
  servers ignore `wait` (they always wait) and never send `working_for`.
- **Rooms**: `create_channel { title, members }` → a `kind: "channel"`
  session with `members` and no `bot_id`. When the user sends a message, the
  @mentioned members reply in turn (all members if nobody is mentioned).
  A bot reply that @mentions another member hands the floor to it, up to a
  bounded number of bot turns per user message. User entries written by a
  bot carry `author`.
- **Who wrote a user entry** (`author`): absent, the user; a bot id;
  `chat:<session id>`, that chat's agent (its message to a bot, the task it
  gave a subagent: a bot's subagent gets the bot id instead); `job:<job
  id>`, a scheduled job's instructions at the start of its run; and the
  harness notes `goal`, `harness`, `subagent:<id>`. Models are told who
  wrote a message where it matters (`[@nova]: …`, `[the user's agent in the
  chat "…"]: …`); a subagent's task and a job's instructions read as before.
- `list_sessions` returns `chat`, `job` and `channel` sessions (subagent
  sessions are internal).

### Model facts and their sources

`ProviderInfo.models` keeps the same fields used by older clients. `ModelInfo.facts?`
adds reported input and catalog context limits, input and output modalities,
attachment and tool support, release date, resolved CLI target, native effort
ids, and standard and fast token rates when known. `facts.sources` is keyed by
field. Each entry has `source` (`custom`, `provider`, `catalog`, or `builtin`),
`checked_at?` (Unix milliseconds), and `stale?` (the last good answer, not a live
confirmation). If a listed model has no source for a capability, the app should
show it as unknown. A conservative internal prompt budget may still be present
in the older `context_window` field.

A complete account inventory decides which models can be picked. `ModelRole`
adds `retired?` and `replacement?` for an existing saved role whose model is no
longer listed. It leaves the saved and resolved role values alone. A catalog
entry cannot add a model to an account's inventory or grant account access.
`ModelUsage.price_origin?` uses the same fact origin. `price_source` keeps the
old enum and may be omitted if the price is directly from the provider.

`providers_changed` also reports new and refreshed model facts and price edits.
Open detail views can reload with their existing requests. Pricing uses an exact
seller, model and mode key. The public snapshot is refreshed daily and on a
coalesced miss. `[pricing].catalog = false` disables both reads and downloads.
`catalog_url` may point to a plain HTTPS mirror without user info or query.
