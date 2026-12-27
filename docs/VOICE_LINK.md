# Voice Link

Voice Link connects a microphone and a loudspeaker to one Tessera chat, for example a small computer in the kitchen.
This page is for people who build such a device. For speaking with the apps, see [Voice](VOICE.md).

It is not another way to sign in to Tessera. The device sends sound, the server runs the conversation, and the
device can do nothing else.

## Set it up

1. **Make a shared chat for it**, with a bot if you like. Give it only the tools and permissions you would give to
   anyone near the microphone. Private chats, helpers, scheduled jobs, rooms and archived chats can't be chosen.
2. **Get a code:** Settings → Devices → **Add…** → **Connect voice to one chat**, then choose the chat. Or run
   `tessera pair --voice CHAT_ID` on a trusted terminal. Both show a code and the server's key fingerprint. The code
   works once, for ten minutes, and only for a voice device. Don't post it or write it to a log.
3. **Pair the device.** Give it a `TESSERA_HOME` of its own. Pass the code on standard input, not on the command
   line, to `tessera voice-link pair --url SERVER_URL --fingerprint FINGERPRINT`. Compare the fingerprint with the
   one on the trusted terminal. The program checks it before it saves a login.
4. **Run it.** `tessera voice-link run` reads raw 16 kHz mono signed 16-bit little-endian PCM from standard input
   and writes the same format to standard output. On Linux this is a start:

   ```sh
   arecord -q -t raw -f S16_LE -c 1 -r 16000 | tessera voice-link run | aplay -q -t raw -f S16_LE -c 1 -r 16000
   ```

   What it is doing comes as JSON lines on standard error, or in a new file with `--state-file`. They hold no words
   and no sound.
5. **The server needs its own speech engines:** under Settings → Web & voice → **More voice settings**, choose
   **Automatic** or **On my server**.

The reference program connects directly to the address you give it. It doesn't fetch the server's other addresses or
extra headers.

**To take access away**, open the device under Settings → Devices and choose **Remove**. The server drops its open
links. Archiving, deleting or rewinding the chat also stops the link and throws away sound that was waiting. A
message the chat already took is not undone.

## Who can do what

**Anyone near the microphone can talk to the chat.** So use a separate chat with few tools.

- The server ties the device to the chosen chat when it takes the code. No request from the device names a chat, and
  it can't choose another.
- It gets only: whether it listens, thinks or speaks, the words of the phrase it just sent, the sound of the answer
  to it, and fixed error texts. It gets no history, approvals, results of tools, notifications, settings or
  addresses.
- It can't approve anything, save passwords or give access to notes. When the chat needs an approval, the link says
  so once and waits, until the limit for a turn. You answer on another device.
- The chat's model is told that the words come from the voice device in the room, not from you. They don't count as
  your own instruction where Tessera checks for one, for example whether you asked to save a skill. The chat keeps
  its own permissions.
- Everything travels end-to-end encrypted, with the same pairing as your other devices. Ordinary and web browser
  connections don't accept a voice device's login.

**Don't say a secret near a linked microphone.** Known secrets and what looks like one, such as login tokens and
one-time codes, are taken out before words are shown or stored. Tessera can't reliably recognize any password, or a
code spoken as words. Nor does that cleaning guarantee that a powerful chat never says something sensitive aloud.

**What is kept.** Sound is handled on your server, in memory or in private temporary files that are deleted after
use. None goes to a cloud speech service, and no recordings are kept, also when **Save audio on this server?** is
on. The words the chat takes are normal chat history and go to that chat's model.

## How it listens and speaks

- English uses live words where the server can. Other languages, a missing engine and an error use Whisper on the
  recorded phrase. Piper speaks the answer.
- With live words, a phrase ends at the recognizer's hint that you paused. Without them it ends after 500 ms of
  quiet. A phrase is at most 12 seconds long.
- Voice Link starts a message only while the chat is free.
- The server speaks whole sentences as they arrive, after checking each for secrets. What was spoken can't be taken
  back if the model changes its text later.
- Two loud pieces of sound in a row, while the link is busy, cut off the old answer and start listening to you. In a
  room with echo the device may need echo cancellation or a push-to-talk button. The server can tell a device to
  drop sound, but not sound its driver already has.
- A stop on another device ends the speaking, with a short fixed notice. A model or speech error says a fixed text,
  without the provider's details.
- **Muting or interrupting stops the voice, not the work.** Use the chat's normal Stop for that, and remove the
  device to take away its access.

## Limits

| What | Limit |
|---|---|
| Sessions | One for each device, four in all |
| A turn | 90 seconds, 900 characters of answer, 30 seconds of sound |
| Quiet | The session ends after 45 seconds without speech between turns, or 10 seconds without sound from the microphone |
| Sound sent | 10 pieces a second, with a burst of six, shared by all sessions of a connection |
| A request | One encrypted message of 8 KiB |

When sound piles up or a write stalls, the connection is closed. The server's space and engine limits are those in
[Voice](VOICE.md#downloads-and-limits).

## Wire

Use native encrypted pairing with `voice_link: true` in the sealed hello. Require `voice_link: true` in the sealed
grant. Do not fall back to plain pairing or retry with a full-device login. The request and reply envelopes are the
ordinary encrypted Tessera envelopes, but `hello` is not needed or allowed.

- `voice_link_open {}` opens the session and returns `{sample_rate:16000, chunk_ms:100}`. It accepts no target,
  route or model options.
- `voice_link_audio {seq, audio}` returns null. Sequence starts at zero for each open and must be gapless. Audio is
  exactly 3,200 bytes of standard base64-encoded PCM after decoding. Send at the speed sound is recorded. Bad size,
  sequence, overload or a stalled connection closes the socket.
- `voice_link_control {action}` returns null. `interrupt` clears the current phrase and voice reply. `mute` discards
  microphone input and stops playback. `unmute` resumes listening. `end` finishes the buffered phrase, half-closes
  microphone input and allows playback to finish before final `idle`.
- `voice_link_close` returns null and releases the session without waiting for a reply. Opening again resets
  sequence. An open session stays on its original connection and is never replayed by the CLI.
- `voice_link` events have an `update` tagged by `kind`. `state` includes `state` (`listening`, `thinking`,
  `speaking`, `idle`). `words` includes final `text`. `audio` includes a base64 `audio` chunk at the same format,
  paced at up to 100 ms per chunk. `flush` tells the device to discard queued playback. `error` includes a fixed
  user-facing `message`.

A separate dispatcher on the server takes only these four commands, and the connection never joins the normal event
stream. The frame limit also counts requests without sound. The 10 seconds without microphone input count only
before `end`.
