# Notifications

Tessera has one inbox and one server decision for every alert. Open the bell for its source, level and repeat count. Tap Why you got this for a plain reason. Settings → Notifications uses simple presets shared by every device.

## Three levels

| Level | What happens | Defaults |
|---|---|---|
| Page | A system alert that can buzz | Your answer or approval is needed, owner-started work failed, an explicitly requested alert or reminder, or a reported security incident |
| Digest | Stored now, included in one quiet summary | Finished replies, bot messages and scheduled checks, including routine urgent flags |
| Silent | Inbox only | Helpers finishing, watched replies and muted updates |

The default preset is Important only. Inbox only keeps all updates in the inbox without system alerts. The default digest is Daily at 18:00 in the server's time zone. Hourly is the other digest preset. Empty digests send nothing. Older custom quiet hours and times remain readable by older clients. Read items, muted items and private-chat items are not copied into the shared summary. Assembly and consumption are one transaction. A restart keeps the next due summary. Missed times produce at most one catch-up summary.

The server records `level`, `source`, `source_key`, `reason` and `repeat_count`. Sources are bot, chat, job, helper, system or external. Job keys survive fresh run chats. Bot messages use the bot key, not the current run. A user-requested chat completion stays a chat source, even when its assistant is a named bot.

Only exact matches of source, kind, title, body and urgent flag are repeats. Different text remains in the inbox. Approvals, secrets and errors never group. An agent's requested phone alerts are capped at 12 per source per hour. Reminders do not consume that cap. Security reports from bots or scheduled work page at most once per source in four hours, persisted across restarts. Later reports go to the digest, never disappear.

The notify tool reports Page, Digest, Silent, a grouped repeat id or a scheduled time. `urgent` alone no longer grants a phone alert. The sender must explicitly supply `reason=requested` for a result the owner asked to be alerted about, or `reason=security` for a real incident. Asking an agent to do work is not asking for a phone alert. Finished replies default to Digest. Scheduled failures also default to Digest. An `at` reminder is reserved for one the owner asked for. The server does not read model prose to verify an incident or request. The reason is observable and the owner can turn that source down.

## Source controls and quiet hours

Inbox updates offer Fewer like this. One tap mutes that source and kind on every device, without muting other kinds such as its approvals. Undo restores the previous choice immediately. Settings lists the muted source and kind with Restore for later. Mutes are ceilings, never promotions. They affect future items and pending summaries. Undo and Restore never replay old pages.

Important only and Inbox only are the alert presets. Existing quiet hours are honored, with reminders and security urgency allowed through. The test alert bypasses presets, source choices and device opt-outs to diagnose delivery. OS permissions, Do Not Disturb and disabled Android channels still win.

Device choices remain **On**, **Only when I'm needed** and **Off**. They narrow the server's decision for that device. Previews remain off by default. Automatic OS alerts and browser OS alerts stay generic unless the app's previews are enabled. Private chats always have generic OS text and never enter a shared digest. Browser notifications are opt-in and only work while the browser is running.

## Looking at a chat

Foreground presence is per device, refreshed every 15 seconds and stale after 45. A desktop tile cannot make the phone's page quiet or mark an arriving item read everywhere. The device looking at that chat records a local acknowledgement so it will not buzz for it later. Entering a chat or explicitly marking it read can still clear it everywhere. A new item arriving while a tile is already open does not trigger that global read action. One exception: a reply that finishes while you are watching its chat (focused) on any device is kept silent everywhere, since you already have it, so your phone doesn't buzz while you read it on the computer. Approvals and other actionable items stay each device's own, and urgent items bypass viewing suppression.

The server sends only deliverable alerts on `notification`. Digest members and Silent items produce inbox invalidations without a system alert. A summary is `kind=digest`, `level=digest`, `quiet=false`, so it goes through the same event and Android background paths but uses silent OS delivery. Ordinary stored Digest members have `quiet=true`.

## Android and test delivery

**Send a test alert** in Settings uses the server's urgent path, now or after one minute. Device reports distinguish **Delivered to this device** from **Waiting for a device report**. Delivered means the platform accepted an OS post, not proof of a sound, network push receipt or that the person saw it. Suppression acknowledgements are not delivery reports. Old apps cannot report delivery and stay Waiting.

Android Page uses a new high-importance **Page** channel. Digest uses a low-importance **Digest** channel with sound and vibration off. Source keys replace stable OS cards. Urgent revisions may alert again on the same card. Existing channel settings and system permissions are not overwritten.

With the app closed and alerts On, `PullJob` connects using the native encrypted client and polls `pending_notifications_v2`. It falls back for older servers. Its persisted periodic job runs about every 15 minutes, batched by Android. Scheduled items use inexact network jobs, not exact or allow-while-idle wakeup alarms. Deep sleep can delay these checks until a maintenance window (about 20 minutes was measured on an emulator with Google services off); approval cards therefore wait an hour before they expire, so a sleeping phone can still answer them. Accepted posts and deliberately suppressed ids are saved separately. A successful native foreground post reports immediately. No Firebase or Google push service is involved.

Keep-alive defaults to **Briefly while a chat is running**. The live connection lasts at most five minutes after leaving the app, or thirty seconds when idle, then closes including its reconnect loop. Waiting approvals and background scheduled work do not extend it. The old **Always** value is read as the same bounded choice. Keep-alive **Off** leaves periodic polling. Turning **Notifications Off** cancels background polling entirely. An explicit test received while this phone is connected can arm one inexact job, with retries until delivery or a day after its due time. A test created on another device can reach a connected phone and arm that check. It cannot wake an already disconnected, opted-out phone. Successful delivery or acknowledgement cancels the temporary check. The five-minute and thirty-second budgets use elapsed time including sleep. Non-waking elapsed-time alarms and a native frame check enforce them at the next CPU wake without deliberately waking the phone. WebView timers pause while the Android activity is hidden and resume immediately on return. No app-held wake lock is needed. Android can defer alerts for much longer than fifteen minutes in deep sleep. A waiting server approval can expire before the next phone check, so periodic polling alone is not a guarantee of actionable approvals. Force-stopping the app prevents delivery until it is reopened.

## Compatibility and verification

New wire fields have serde defaults. Old clients ignore levels and still honor `quiet`. Typed automatic alerts, including summaries, require `negotiate_notifications` on every connection. Old servers reject new requests and the UI reports that without changing existing device controls. Notification permission is never turned back on automatically.

Synthetic replays exercise the strict policy without real notification content. Finished replies and routine urgent checks stay in Digest. Only approvals, secrets and failed owner-started work remain Page in a busy-week count replay. A target of zero to three phone alerts on a typical day is not a hard quota that could hide an approval or an explicit reminder. A real week and closed-app Android delivery remain release acceptance checks.

Targeted tests cover defaults, exact repeats, explicit requested alerts, security rate limits and restart persistence, source and kind mutes, per-device viewing, atomic and empty digests, receipts and count replays. Browser e2e covers grouped notes, confirmed tidy proposals, archive search and restore, Fewer like this and Undo, reasons and presets at desktop, phone, cover and Fold widths in both themes.

## Homelab inbound design, not enabled or implemented

Do not point ntfy, Gatus or Wazuh at the agent RPC or reuse a device token. This batch deliberately adds no inbound HTTP endpoint. Adding a public bearer-authenticated write surface deserves its own security review. No external content is ever sent to an agent as instructions by this feature.

A follow-up can implement the following narrow contract.

- Off by default, returning 404 while off. Owner Settings creates, labels and revokes each source. No agent tool can enable it or grant paging.
- `POST /api/notification-sources/<opaque-source-id>/events`, TLS only except direct loopback, no cookies and no CORS. Authorization is a per-source random 256-bit bearer token shown once, never in a URL. Store only its SHA-256 hash and compare in constant time. Revocation takes effect before each write. Never log the authorization header or message body.
- Plain UTF-8 `text/plain` body, up to 4096 bytes before allocation. No HTML, markdown rendering, links, attachments, commands, chat ids or agent destinations. One bounded title can be derived from the first line, the rest is body. Validate controls with the existing plain-text limiter. Source name, identity and permission come from the token record, not the submitted text.
- Default level Digest. An optional `X-Tessera-Level` asks for page, digest or silent, but the server caps it at the owner-granted source level. A source cannot assert urgent to bypass its cap or quiet hours. Owner-granted security paging is a separate explicit permission.
- Per-source token bucket of 10 events per minute with a burst of 10, global 120 per minute, bounded concurrent body reads and 30-second header/body deadlines. Return 413, 415 or 429 with `Retry-After` as appropriate. Authenticate before reading the body. Failed tokens share a bounded IP/global limiter. Limit source count and stored events. Never print or return token hashes.
- Store `source=external` and the trusted source key with the same levels, repeat grouping, reason, retention, digest and inbox controls. Never start a chat, agent, schedule, tool or URL fetch on receipt. Keep audit metadata with ids, fixed result classes and counts only.
- Tests must cover off-by-default, missing/wrong/revoked tokens, constant-size failures, no accidental device-token acceptance, body/time/concurrency limits, plain text rendering, no agent dispatch, paging caps, quiet hours and exact repeats. A separate security review must sign off before enabling it.

For Gatus, use a custom webhook alert whose URL is the endpoint above, with `method: POST`, `Content-Type: text/plain`, the per-source Authorization header and `body: "[ALERT_TRIGGERED_OR_RESOLVED] [ENDPOINT_NAME] [RESULT_ERRORS]"`. Have Gatus wait several failed checks before requesting Page. Keep its token in the service's local secret store. Verify placeholder names against the installed Gatus version before rollout.

For ntfy, use a dedicated subscriber/forwarder service to read only the chosen topic and POST each message as plain text with the per-source header. Native ntfy HTTP publish/subscription JSON is not an inbox API or an instruction format. Give each producer a distinct token so muting Gatus never mutes Wazuh. Wazuh can use a narrow custom integration with the same POST contract. Do not configure these until the endpoint and its review exist.
