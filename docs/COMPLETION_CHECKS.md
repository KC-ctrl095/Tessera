# Completion checks: internal protocol

The completion check prevents an agent from ending a turn with actionable work left.
It is not a message to the user. A ledger already explains what is done, blocked or
waiting, so there is no separate “Checked” footer and no setting for it.

## Entry and stream contract

- Native agents receive `[Completion check]` as a `harness` user entry.
- Claude Code receives the same instruction through the main agent's Stop hook
  `additionalContext`, without a preceding user entry.
- An acknowledgement is persisted with assistant `author: "harness:completion"`.
  Its model history and usage remain intact. A mixed acknowledgement plus `task`
  calls retains the tool calls but not the protocol prose.
- Snapshots and `entry_added` omit the check and the acknowledgement's words at the server
  (`for_client`), protecting clients that predate the marker. The marked entry itself is
  sent, empty: it is how a client knows that the run ended there. Without it the steps an
  agent took in its check looked like work going on, the next message like one sent into
  that work, and the idle time between like work. Sequence numbers can have gaps. A check reply is held
  from live display until committed; substantive replies are still delivered.
  Outside a check, the same words are ordinary content and stream normally.
- Rust clients share `tessera-proto` detection. The Solid UI has the corresponding
  `completion.ts` helper. A conservative old-server/history fallback recognizes
  bare ✓, ✔, ✅ and one-line Done/Checked/OK/Okay/Acknowledged with a mark, only
  in the entry directly after a server-authored `[Completion check]`. An assistant
  quoting the label does not establish that context. A mark without that context
  is ordinary conversation, and “✓ Tests passed” is substantive in either case.

## What stays in view after a turn

The completion protocol and the visible answer are separate. A real user
message, including an authored request, starts a turn. A helper report or a
non-bookkeeping call starts another stretch of work. Harness notes and goal
nudges do not. Within a message the order of the parts matters. Text after a
real call in the same message belongs to the new stretch. If nothing follows
the last work, keep the last message with words, including on Stop.

Keep substantive text from each deliberate ending in the same turn, even when
more work, a harness check, or a helper report follows. An ending has `stop` set
to `stop`, no error, and no tool call. Claude Code's Stop hook doesn't write a
check entry, so this rule doesn't depend on finding one. No `stop` field means
no evidence of an ending. An interrupted or cut-off reply is not an ending,
but the normal tail and fallback still apply to it.

Also keep the answer text after the last real work. If that tail is at most
160 Unicode code points in total, counting one separator between trimmed
parts, and contains no list, table or code block, it could just be a receipt.
In that case walk back to the two nearest earlier assistant messages with
answer text. Keep their result parts in order, without crossing a helper
report or a user request. Numbers, inline code, ordinary punctuation, multiple
parts and the language of the receipt do not disqualify it. A longer or
structured tail does not restore other earlier text.

Only trim a clear, short English lead-in from an earlier ending, from the
restored text or before bookkeeping. For example, “Checking the manifest.” is a plan. “Checking the
log revealed corruption.” is a finding. The matching favors leaving an extra
line in view when the wording is unsure. A no-tail fallback can still show
its last words even when they are only progress.

Fold a bookkeeping lead-in only if later answer text follows. Fold an exact
repeat of the preceding answer after a server-authored `[Check]` verification
note, keeping the original. Do not fold an ordinary repeat or a check reply
that adds news. The check note's label must begin its first nonblank text
part. The hidden `[Completion check]` protocol note and existing
acknowledgement marker have the same wire shape. A model-facing helper report
keeps the whole turn's assistant text except lead-ins and protocol messages,
including exact verification repeats. A requested structured output is
checked against only the newest kept message, not earlier JSON in the report
or chat.

Rust and TypeScript share `answer-rules.json`, including the edge whitespace
set (U+0085 is whitespace and U+FEFF is not). Both assert entry sequence and
part index in `turn-answers.json`. The preview and finished notification pick
one line from the newest message the turn keeps. Skip lead-ins and Markdown
fence lines. Use no line if nothing qualifies in that message. Never use an
older statement such as “It is running.” after “I’ll check again.”, even
though the chat still shows both. A preview reads only its turn through
its own entry, even if the history cache is cold. A room reply uses the rule
on the current speaker's entries.

| Turn shape | Visible or reported after |
|---|---|
| `It is 42.` with a read, then `Done.` | Both lines |
| Spanish backup location with a read, then `Listo.` | Both lines |
| Finished backup location, `One more look…` with a read, then `Done.` | Backup location, then `Done.` |
| Finished entrance instruction, return instruction with a read, then `Finished.` | Both instructions, then `Finished.` |
| Helper says `Shard two is stale.` with a grep, then `All set.` | Both lines in the parent report |
| `Resume from the last saved chunk.`, verification note, exact repeat | The original only in the folded turn |
| Read, task and memory lead-ins, then `The tests passed.` | `The tests passed.` in the folded turn |
| Manifest and hash lead-ins with tools, no ending | `Now comparing the hashes.` |
| Standalone inventory plan, grep, then `It is 42.` | `It is 42.` |
| Earlier prediction without a recorded stop, helper report, correction | Correction only |
| `✓ Done.` in reply to the harness or an ordinary request | Hidden only after the harness check |
| Warning with a read, then `Checked 2 files.` | Warning and receipt |
| An ordered list or fenced code | The structured answer on its own. No fence in the preview. |
| French backup location with a read, then a French receipt | Location and receipt |
| 120 results with reads, then `West.` | Last two results and `West.` |
| `Checking the log revealed corruption.` with a read, then `Done.` | Finding and `Done.` |
| `It is running.`, bookkeeping, then `I'll check again.` | Both in chat. No preview line. |

## Skip rules

The ordinary bound is one check per turn. A persisted digest includes just the
open plan/criterion text and statuses (sorted, retaining duplicates). Numbering,
closed steps, notes and evidence wording do not cost another model turn.

Blocked plan items are explicitly waiting and omitted from actionable plan work.
Unchecked/unmet criteria are evaluated independently: a blocked device step cannot
hide a fixable test criterion. The ledger has no per-item helper dependency links,
so an in-progress item is not considered waiting merely because any own helper
runs. Mark genuinely waiting plan work `blocked`; criterion `unverifiable` plus
evidence records a criterion that cannot currently be checked.

Native ledger checks also bypass the no-ledger tool/delegation heuristic: a helper
result or a plain post-restart answer cannot hide independently open ledger work.
The agent may acknowledge leaving the same open-state digest on purpose. That
cache (including any pending in-flight acknowledgement) is invalidated when this
chat receives an own-helper result, including before queued report admission, or
when a restart interrupts the chat or its own child. A persisted value-free
`claude_dependencies` marker also invalidates an idle Claude parent on restart
when a background command has no child session; unaffected idle chats retain
acknowledgements. Task start/removal persists the marker and final completion
clears it. It is not a roster or a public protocol field.

Claude Code's next main Stop can check after an actual tracked task transition.
An admitted native `agents` helper report renews that allowance only when its
exact main-chat UUID + content + FIFO echo confirms acceptance (`send_input` /
`accept_input`), not merely when saved/enqueued. Child/synthetic/foreign echoes,
duplicate source reports and duplicate/unknown task notifications cannot renew
it. Unaccepted reports retain the old resume boundary and force full ledger
redelivery, composing with confirmed-ledger receipts. Conversation rewind also
clears the cache. Pending/actionable work and independent criteria still check.

## An answer that says it goes on by itself

"I'll look again in an hour", or a training left running in the background, or let
go of so that it runs on by itself (`nohup train &`, `systemd-run`): when nothing
brings the agent back (no `job` `wake`, no helper at work, no queued
message), the chat would rest until its person writes and look as if it had
stopped. The harness then asks once in that turn, with the same
`[Completion check]` label and the same hidden acknowledgement
(`engine/job_wakes.rs`, `come_back_note`). The agent sets the wake, says that it
can't go on by itself, or answers with the mark alone when there is nothing to go
on with, such as a server that just keeps running.

- Asked only in chats that may wake: the person's own, with or without a bot, not
  read-only, not private, not a helper's, a scheduled run's or one that answers
  another bot.
- A command is asked about once, however many turns it runs on. One that listens
  on a port is taken for a server and never asked about.
- Work that was let go of is known by its command line, here and on another
  computer (`tools/bash/queue/words.rs`, `runs_on`), and only in the turn that
  did so. The question then shows how to follow it: a background command that ends
  when the work does, and the wake on that.
- What an answer promises is read from its first and last four sentences
  (`promises_to_go_on`): who does it, and when. A condition ("if it fails"), a
  question, a quote, code or anything the person has to do first is no promise.
  In another language than English nothing is recognized, but a command that is
  left running or let go of is asked about all the same.
- It comes before the check of the plan, and that one doesn't come while the chat
  waits: what is open is what it waits for.
- While a wake is set the turn isn't announced as finished.

## Complete path map

| Surface | Production path / symbol | Treatment |
|---|---|---|
| Check construction and open-state comparison | `crates/core/src/tools/meta.rs`: `completion_note`, `completion_state` | Only explicitly blocked plan items wait; open criteria are independent. |
| Native check delivery | `crates/core/src/engine.rs`: `agent_loop`, `completion_check` | Check remains in model history, never in device transcript. |
| Claude Code Stop hook | `crates/core/src/engine/claude_code.rs`: `claude_hook`, `stop_output`, `claude_flush` | Main reply committed before deciding to check, so an ack updates the skip state; child Stop hooks do not flush the main reply. |
| Persisted marker (native, Claude, helpers and bot turns) | `crates/core/src/engine.rs`: `append`, `record_entry`; `crates/proto/src/completion.rs` | Ack stamped centrally; `for_client` omits the check and the ack's words from `entry_added`. |
| Persisted skip state | `crates/core/src/store.rs`: `SessionInternal.completion_acknowledged`, `.completion_pending` | Internal-only optional state; no public wire-schema change. |
| Cached reasons after dependencies/restart | Core `engine.rs`: `invalidate_completion`, `record_entry`, `mark_interrupted`; `engine/subagents.rs`: `deliver_report`; `engine/claude_code.rs`: `accept_input`, `claude_dependencies`, tracked task completion | Own native report renews Claude Stop only on correlated acceptance. Runtime dependency marker expires idle background-command acknowledgements on restart, with no child required; duplicate/foreign transitions cannot renew. |
| Reconnect/history | `crates/core/src/engine.rs`: `snapshot` | `for_client` as for live entries; pending/ack streaming omitted. |
| Live text, native and Claude | `crates/core/src/engine/deltas.rs`: `send`, `finish`; both engines call `finish` before stream end/flush | Pending check replies held, substantive text released. Ordinary text streams normally. |
| The chat in every app and browser | `apps/tessera/ui/src/lib/completion.ts`, `transcript.ts`: `deriveItems`; `components/chat/Transcript.tsx`; `Messages.tsx` | Source marker and legacy fallback; no mark, harness check row or Checked footer. Real answers/tools after a check remain visible. |
| Copy answer and message count | UI `transcript.ts`: `turnText`; `components/chat/Transcript.tsx`: `messageCount` | Copy uses the same selected text as the closed turn; protocol is not counted. |
| TUI committed/live transcript | `crates/cli/src/tui/transcript.rs`: `quiet_checks`, `last_assistant_text`; `tui/ui.rs`: `draw_live` | Source marker or adjacent legacy check reply is omitted, including from answer copy. |
| Terminal `tessera run` output/report | `crates/cli/src/run.rs`: event processing | No protocol entry becomes final output (including JSON); source and legacy stream-prefix buffers prevent marks from printing live. |
| Chat previews | Core `record_entry`; rewind preview reconstruction in `engine/rewind.rs`; UI `store.ts`: `normInfo`; TUI `app.rs`: `session_search_text` | Newest kept message, without a stale fallback or a shape-only filter on the client. |
| Titles | Core `generate_title` / `local_title` | Generated from the first user message, not the last assistant answer; no ack input. |
| Finished notifications | `crates/core/src/engine.rs`: turn-end notification; `engine/notify.rs`: `last_words` | Last substantive answer selected; ack-only turns cannot produce a generic Finished alert. |
| Agent/scheduled/missed notifications | Core `engine/notify.rs`: `send_notification`, list, due delivery, pending | Protocol rejected on send, filtered from old stored notifications/replay. |
| Browser/app UI notifications and scheduled list | UI `lib/alerts.ts`: `receiveNotification`; `components/settings/NotifySections.tsx` | Old-server protocol is neither toasted nor shown in scheduled settings. |
| Native OS notifications, including Android background pull | `apps/tessera/src-tauri/src/notify.rs`: `agent_message`, `session`; `notify/pull.rs`: `decide` | Old-server marks acknowledged without OS posts; meaningful preview preserved. |
| Helper reports / agent tool reports | `crates/core/src/engine/subagents.rs`: `child_answer`, `subagent_report`; `engine/attempts.rs`: `last_text` | Report and attempt text use the shared answer selector within the saved attempt boundary. |
| Spoken answers | UI `lib/voice/conversation.ts`: `update` | Plain replies can start while streaming. When earlier text comes with a tool and may be an answer, hold later speech until the answer is known. Do not fill earlier gaps after later words are audible. |
| Bots, rooms and bot handoff replies | Core `last_reply_by` and its callers (`channel_loop`, `bot_reply_text`, handoff engine) | Same marker/fallback filtering; an ack cannot become a bot's report or trigger mentions. |
| Recall and search | Core `tools/meta.rs`: recall entry/window/search; `store.rs`: `searchable_text` | Protocol absent from new full-text index and filtered from old hits/history. Raw DB/model history remains internal. |
| Checkpoint, recovery and memory-review summaries | `crates/core/src/context.rs`: `transcript` | Protocol omitted before summaries or report text are built. |

## Regression coverage

- Rust and UI both read `apps/tessera/ui/tests/fixtures/turn-answers.json`,
  including bookkeeping, check replies, real tools, goal nudges, Stop and
  tools-only turns. The browser `turn-answer` suite checks the same visible
  answer row at the idle transition.
- Core unit tests: independent criteria under blocked plans; actual parent helper
  activity, queued finished reports with another slow helper, stale in-flight marks,
  idle-parent child restart invalidation, semantic digest and narrow ack detection.
- Native mock-model integration: raw marker persistence, clean events/snapshots,
  unchanged-note skip, changed-status recheck, real checked answer retention,
  notification rejection/history filtering and ack-only automatic-alert suppression;
  blocked-plan criteria, foreground delegation and interrupted plain-answer recovery.
- Claude fake CLI: a Stop acknowledgement without a user check entry is internal;
  unchanged/new-note turns do not re-ask. Independent criteria under a blocked plan,
  two own helpers with one report ready, replayed notifications and interrupted
  recovery are covered through real fake-process Stop hooks. Native bridged
  `agents start` reports test one live CLI, unconfirmed/confirmed/duplicate echo,
  lost input and resumed full redelivery. Idle outstanding background Bash tests
  persist/expire reasons on restart without a child, alongside an unaffected
  idle chat. Unknown stop-storm notifications and disabled checks remain bounded.
- CLI: legacy streamed marks are buffered for terminal/JSON output; a substantive
  checked answer releases its held prefix exactly once.
- TUI: source-marked acknowledgements are hidden even without a preceding check.
  Unmarked text without a check remains visible, as does meaningful checked text.
- Native notification unit test: live/scheduled legacy marks produce only Ack,
  not Post/WakeAt; Android pull also omits them.
- UI `completion` and updated `extras` suites: desktop, a 344-pixel phone and an open
  foldable in light and dark, both engines, helpers, source markers, copied answers,
  old previews, alerts, scheduled notifications and meaningful checked text.
  Successive old-server stream deltas buffer only an ack prefix, then show real
  short answers (including “✓ Tests passed”) before any assistant entry commits.
