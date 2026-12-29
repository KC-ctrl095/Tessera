# Voice

Talk to any chat and hear it answer. This page is for everyone who would rather speak than type, and for whoever
runs the server: who hears you, what it costs, what gets downloaded, and what to do when something doesn't work.

- **Dictation:** your words become text in the message box.
- **Voice conversation:** the answer is read out and Tessera listens again, like a phone call. Talk over it to
  interrupt.

**Voice is free and private unless you choose otherwise.** Speech is turned into text, and text into speech, on your
own device or your own server. Nothing goes to a cloud service unless you pick one.

## On this page

- [Using it](#using-it): dictate, talk, turn voice on, the phone's assistant shortcut
- [Where speech is handled](#where-speech-is-handled): your device, your server, a service, and what cloud speech
  costs
- [Your server's engines](#your-servers-engines): what is downloaded, and how to turn that off
- [The natural English voice](#the-natural-english-voice)
- [The final words of a phrase](#the-final-words-of-a-phrase): why names come out right
- [Whisper on a stronger computer](#whisper-on-a-stronger-computer)
- [Privacy](#privacy)
- [When something doesn't work](#when-something-doesnt-work)
- [How it works](#how-it-works-for-developers), for developers, and [planned](#planned)

## Using it

### Dictate

Tap the microphone in the message box, speak, and tap it again or press Enter. The words land in the box, where you
can check them before you send. A device's own engine and fast servers show the words while you speak. Or hold the
microphone while you speak: letting go sends at once.

**Review tapped dictation before sending?** (Settings → Web & voice → **More voice settings**) decides whether
tapped dictation waits for you or goes straight away.

### Talk

Tap the waves button. It takes the place of Send while the message box is empty.

- When you pause, your words are sent to the chat's model, and the answer is read out while it is written. Your
  latest words stay in a small line above the message box. Lighter words may still change.
- Tessera waits longer at a hesitation or an unfinished phrase.
- Talk over the answer or press **Interrupt** to stop it. **End**, or Escape, turns the microphone off. Work you
  already asked for goes on until you stop it.
- An approval says "Needs you in the chat". Speech can't answer it.

**You see Send instead of the waves?** The button appears when the server's natural voice is ready and fast enough.
Without it, dictation still works. To talk anyway, choose a voice yourself under **More voice settings**: one under
**Server's voice**, a cloud voice with your key, or **On this device**.

**The microphone is on only after you tapped it.** The middle of the voice mark shows when it is. The mark changes
shape for listening, thinking and speaking. The microphone goes off when you end voice, close or change the chat,
lose the connection or put the app away. Starting voice in another tile ends the first one. After a lost connection
it never comes back on by itself.

### When voice is off

The microphone then records nothing and opens a card, **Voice is off**. It offers **On this device** and **On my
server**, which are private. **Use OpenRouter (your key)** shows only when the server has a key, and it says that it
costs money. Your choice is saved for all your devices, and dictation starts here. **Not now**, Escape, leaving the
app or changing servers closes the card.

### The phone's assistant shortcut (Android)

In Android's settings, under Apps → Default apps → Digital assistant app, choose Tessera. The shortcut then starts a
conversation, or dictation where there is no conversation. The phone has to be unlocked. **More voice settings →
Phone assistant** chooses the chat it opens: a fresh one that goes on for 5 minutes, always the same one, or a bot.

## Where speech is handled

**Settings → Web & voice → More voice settings → Where speech is handled** has one choice for all your devices:

| Choice | What happens |
|---|---|
| **Automatic** (recommended) | Your device's own engine when it has a private one, otherwise your server's. In the Android app, what you dictate is heard by your own server when it is ready ([below](#what-each-device-can-do)). Never a cloud service. |
| **On this device** | Only the phone's or computer's own engine. Each device uses its own. |
| **On my server** | Your Tessera server turns speech into text and back. |
| **OpenAI (your key)** | OpenAI's transcription and speech, paid by you with an API key. A ChatGPT plan doesn't pay for speech. |
| **OpenRouter (your key)** | Transcription and speech through OpenRouter and its speech providers, paid by you with an API key. |
| **Off** | The microphone opens the card above and records nothing. |
| **Another transcription service** | Only turns speech into text: Whisper on another machine, Groq, OpenAI, or an address of your own. Your sound goes only there. Its key is stored on the server and never shown again. |

Whatever you choose, your chat's model writes the answer. The same place has the language, the server's speech model
and voice, and the downloads.

### What each device can do

- **Android app:** the phone's own recognizer (Android 12 and later) and its voices that work offline. With
  **Automatic**, the two ways of talking go to different places:
  - **Dictation** is heard by your own server when it is ready to show live words in your language and the
    connection is up. The sound travels over the same end-to-end encrypted connection as your messages, is turned
    into words there, and isn't kept. (If you turned on **Save audio on this server?**, there are no live words, and
    the phone listens.) The server hears far more accurately than the phone and listens a second time when you
    finish. When the server isn't ready, has no live words for your language or can't be reached, the phone's
    recognizer does it.
  - **Conversations** keep the phone's recognizer: no sound leaves the phone, and it notices sooner when you talk
    over an answer.
  - If the phone doesn't have your language, or its recognizer stops with an error, **Automatic** lets your server
    listen for the rest of that session, without an error message. A missing language is remembered until the app
    starts again.
- **Desktop app and browsers:** answers are spoken with the computer's own voices. Hearing you on the device needs a
  browser that recognizes speech locally, as recent Chrome can. Browsers that would send your voice to their maker's
  cloud aren't used. Elsewhere **Automatic** uses your server.

**On this device** and **On my server** always do exactly what they say.

### Cloud speech, and what it costs

Speech is billed apart from the chat's model. These are OpenRouter's prices as of October 2026. They can change, so
look at the provider's page.

| OpenRouter | Model | About |
|---|---|---|
| Hears you | `openai/gpt-4o-mini-transcribe` | $0.003 a minute |
| Speaks | `elevenlabs/eleven-v4-turbo`, 21 voices (**OpenRouter voice**, Sarah unless you choose another) | $0.04 for 1,000 characters, roughly a minute of speech |

- With the OpenRouter choice saved, **Hear the saved voice** plays one short sentence, charged to your key.
- Tessera uses the key of a provider whose address is exactly `https://openrouter.ai/api/v1`, or
  `OPENROUTER_API_KEY` from Passwords & keys. A provider's name alone is never enough. The key never reaches your
  devices.
- For OpenAI it is the key you saved in Passwords & keys as `OPENAI_API_KEY`, or in Models.
- A cloud choice sends one request for each finished phrase, never repeated ones for live words.

## Your server's engines

**The server downloads its speech programs by itself, without anyone asking**, a few seconds after it starts. They
come from github.com, huggingface.co and alphacephei.com. (GitHub and Hugging Face pass a download on to their own
file storage.) Those sites see the server's address and which files it fetched, nothing else. Setup and chats don't
wait for it.

**To turn it off**, switch off **Get voice ready in the background** (Settings → Web & voice → **More voice
settings**), or set `prepare_in_background = false` under `[voice]` in the server's `config.toml`. With voice off
nothing is downloaded either.

| Program | What it does | Download | Runs on |
|---|---|---|---|
| [whisper.cpp](https://github.com/ggml-org/whisper.cpp) | Turns a recording into words, in every language it knows | 4–10 MB, and a model: 32 MB (*tiny*, for slower computers) or 60 MB (*base*) | Linux and Windows on x64 and ARM64. [On a Mac](#on-a-mac) you install it yourself |
| [Vosk](https://alphacephei.com/vosk/) | Shows words while you speak, in English, Dutch, German, French and Spanish | 2–15 MB, and one model of 40–47 MB | Linux on x64 and ARM64 (needs `unzip` or Python 3), Windows on x64 |
| Parakeet, run by [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | Hears a finished English phrase again, with punctuation | about 117 MB | Linux on x64 and ARM64, Windows on x64 |
| [Piper](https://github.com/rhasspy/piper) | Speaks English, Dutch, German, French and Spanish | the program, and 63–77 MB a voice | Linux on x64 and ARM64, Windows on x64 |
| [Pocket TTS](https://github.com/kyutai-labs/pocket-tts) | The [natural English voice](#the-natural-english-voice) | about 233 MB | Linux and Windows on x64 with AVX2, Linux on ARM64 |

For English on Linux x64 that is about 180 to 210 MB, 117 MB more for the second hearing, and 233 MB more where the
natural voice can run. **Details** at the switch says what it is for your server.

- **Checked:** each file comes from an official release and must match its exact size and SHA-256 before it is used.
  They are kept under `voice/` in the server's data folder.
- **Your language:** the one you saved wins. Otherwise the server uses its system's language, else English. If that
  isn't your device's language, recordings are used until you choose your language in Settings.
- **English** gets Whisper's English-only models (*tiny.en*, *base.en*), which make far fewer mistakes than the
  general ones of the same size.
- **Vosk** adds no punctuation. Its hint that you paused helps to decide when a phrase is over.
- The server looks again when it restarts and when the language, the speech model or the voice changes. It fetches
  only what is missing or changed.

### On a Mac

A server on a Mac downloads nothing by itself, because none of these programs is published in a form that works
there.

- **Speaking:** your browser or your phone reads the answers, with its own voices.
- **Dictation:** your phone does it itself, and so does a browser that recognizes speech locally. For the others,
  install Whisper with [Homebrew](https://brew.sh): `brew install whisper-cpp`. Then stop `tessera serve` with
  Ctrl+C and start it again. The server fetches a speech model (32 or 60 MB) and turns what you say into words.

### Downloads, and limits

- The switch shows the progress, or why it is waiting. **Details** has **Check now**: it downloads and tests by
  hand, also with background downloads off. With voice off it doesn't download.
- Downloads take turns, at low priority. They wait when there is little space, on a connection with a data limit
  where the system says so (NetworkManager on Linux, Windows' connection cost), and when a source can't be reached.
  They try again after 15 seconds, then less often, at most 5 minutes apart, and reuse half-finished files where the
  source allows it.
- On a system that doesn't report a data limit, turn the switch off, or set `TESSERA_VOICE_METERED=1` for the server
  to block downloads.
- If you tap the microphone while something is still missing, the app says **Getting voice ready…** and starts to
  listen when it can. You can cancel. **Automatic** uses your device's own engine meanwhile, where that works.
- Downloads, scratch files, kept recordings and the engines leave 20 GiB of the data disk free.
- A clip is at most two minutes and 16 MiB. Each engine has one deadline for everything it does, a memory limit (2
  GiB, 3 for the natural voice, 4 for the second hearing) and limits on what it may write.
- Stop ends the transcription or speech that is running and leaves the chat connected.
- On Linux and Windows the server keeps one Piper voice ready for two minutes between sentences. Requests take
  turns, and an interrupted sentence is never played for the next request. If the ready voice fails twice, one
  sentence is made the slower way. When your words were heard on the server, Piper starts to load while the answer
  is being written. It gets no sound and no text for that.

## The natural English voice

For English, the server speaks with Kyutai's [Pocket TTS](https://github.com/kyutai-labs/pocket-tts) where it runs
well, and with Piper everywhere else. It sounds more like a person than Piper does.

The conversation button appears once the natural voice passes its speed check. It stays during a short rest. If the
server needs the standard voice instead, you can still dictate. Picking a standard voice yourself turns the button
on, even for languages without a natural voice. You can also use a cloud voice with your own key or **On this
device** for the device's voice.

- **What it downloads:** the official program (about 8 MB, 24 MB unpacked), the English model (219 MB) and one voice
  (about 6 MB), each checked against its pinned size and SHA-256, the same way as the other engines. Piper's English
  voice is kept as the stand-in.
- **Which computers:** Linux and Windows on x86 processors with AVX2, and Linux on 64-bit ARM. Processors without
  AVX2 keep Piper, because there is no official program for them yet ([your own
  build](#advanced-your-own-build-of-the-natural-voices-program)).
- **Fast enough here?** After the download the server speaks one fixed sentence twice at the lowest priority and
  keeps the slower result. It measures two things: the work per second of speech, and how long you would wait for
  the first sound of that sentence when it is streamed (see below). If the computer needs more than 0.75 seconds of
  work per second of speech, or the first sound would come later than Piper has a whole sentence ready (0.40 seconds
  per second of speech), Piper speaks instead and Settings says so next to the voice ("too slow on this computer").
  The same check times Piper on this computer: on a fast one, where Piper has that sentence in a few tenths of a
  second, the natural voice must start within half a second of it. A slow result is checked again after a day, at a
  time when nobody has used the voice for five minutes (measured beside a conversation it would read slow again). A
  program the processor cannot run at all is not tried again.
- **One voice per reply.** The server remembers the choice for the current reply on each device. A new reply on that
  device replaces it, even if you return to the earlier reply later. A named reply expires after an hour without a
  sentence. Older apps that send no reply ID get twenty seconds instead. A rest starting or ending does not change
  the voice mid-reply.
- **Never silence.** If the natural voice is not loaded (it unloads after five idle minutes), Piper speaks that
  reply and the natural voice loads in the background for the next. If it is still starting, busy, or goes quiet,
  Piper takes the sentence after about the time Piper needs for it (a second or two), and keeps the rest of that
  reply: one change of voice at most, and only when the natural voice cannot go on.
- **If it fails:** Piper speaks the rest of that reply, the natural voice rests for ten minutes (twice as long each
  time it has to rest again within two hours, eight hours at most), and Settings says so next to the voice. Being
  busy, still starting, or restarted by the system after a long life is not failing: nothing rests then.
- **Small computers:** with fewer than four processors or less than 3 GB of memory the natural voice is not offered
  or downloaded. On Linux it also needs Landlock ([SECURITY.md](SECURITY.md#speech)). Without it Piper speaks.
- **Your choice wins:** with **Choose by language** English uses the natural voice. A Piper voice you picked stays.
  The natural voices are in the same voice list, marked "(natural)": Alba (the default), Marius, Javert, Fantine,
  Eponine and Azelma.
- **No voice cloning:** Tessera uses Kyutai's weights without voice cloning and only these built-in voices. It never
  sends the program a recording or an address, only the words to say.
- **How it runs:** like Piper, one resident worker that stops with the server and after five idle minutes, below the
  server's priority, with a cleared environment and memory and time limits. The program answers only on the server's
  own address 127.0.0.1, on a port the system picks. **It asks for no password: while it runs, other programs on
  that computer can use it too.** On Linux it can't open connections to anywhere, on Windows it can ([the
  details](SECURITY.md#speech)). It uses up to eight threads, leaving two cores for the server.
- **Speed:** it makes speech faster than it plays, and the apps play a sentence while the rest of it is still being
  made: see the next section.

### Hearing a sentence while it is still being made

An app can ask for a sentence in pieces. The server then sends the sound as its voice makes it, and the app plays
the pieces back to back, so the first sound does not wait for the last word.

The rule that matters is that you never hear a gap inside a word:

- **The start waits for enough sound, not for the sentence.** The server sends a sentence on only once the sound it
  has in hand lasts at least as long as its voice still needs for the rest (plus a tenth, plus a tenth of a second,
  and never less than 0.16 seconds: two of the voice's 80 ms frames). It knows how long the rest takes from the
  speed of its latest sentences, and from how late this sentence's first sound was. On a fast computer that is a
  fraction of a second. On a slow or busy one the start moves back, as far as the whole sentence. This is needed
  because the natural voice hands over sound in lumps that grow (80 ms, 160 ms, 320 ms, then seconds at once):
  played from the first sound, a slow computer would leave you without sound for a second or more in the middle of a
  sentence.
- **If the sound runs out anyway** (a phone link that stalls), the app finishes the phrase it is in, waits once at a
  pause between phrases if it has one in hand, and goes on when the rest of the sentence has arrived. It never plays
  a few words, stops, and plays a few more. The server marks the pauses for this (120 ms of quiet or more; the gap
  inside a word is shorter).
- **Only where it is not later than Piper.** On a slow computer the lumps are so large that a long sentence could
  only start late. On an older processor without AVX2 a sentence of 20 words started after about 3 seconds in pieces
  and almost 4 whole, and Piper had it whole after about 2. A short sentence started in under a second with either
  voice. So the speed check measures that wait too, and on such a computer Piper keeps speaking. Results differ from
  run to run on the same computer, so the slower of two runs counts.
- **A voice that falls behind rests, after the reply.** A sentence that fell behind the listener once (it was longer
  than its text suggested) only makes the next sentences start with more in hand. If it happens again soon after, or
  the voice needs more than 0.90 seconds of work per second of speech at that moment, Piper speaks whole sentences
  from the next reply on, for ten minutes (longer when it keeps happening), and Settings says "busy just now" next
  to the voice.
- **Piper** cannot hand over part of a sentence, so its sentence arrives whole.
- **Older apps** ask for whole sentences and get them. They hear the natural voice only where it has a whole
  sentence about as soon as Piper: at most 0.40 seconds of work per second of speech. Everywhere else they keep
  hearing Piper until the app is updated.
- **Stopping** (you start talking, or tap Stop) ends the sentence at the server too: the voice stops making the
  rest.
- The pieces go only to the device that asked, over the same encrypted connection as everything else. At most eight
  wait at the voice and a few more in that connection's queue (the server sends the next piece only once that queue
  is nearly empty). A device that reads slowly holds the voice back instead of filling the server's memory, and one
  that takes nothing for ten seconds loses that sentence.

### Advanced: your own build of the natural voice's program

Kyutai's official program needs a processor with AVX2. On a computer without it (an older server, a virtual machine
with a plain processor type) there is no official program yet, and the server speaks with Piper.

If you can build the program yourself for your processor, you can tell the server to use your build. This is off
unless you set it, and it is at your own risk: Tessera cannot know what a program you built does. It runs it under
the same limits as the official one (a cleared environment, memory and time limits, no outgoing connections on
Linux), and nothing is downloaded for it. The model and the voices are still the official files, checked against
their pinned sizes and SHA-256.

1. Build `pocket-tts` from Kyutai's source for your processor, for example with
   `RUSTFLAGS="-C target-cpu=x86-64-v2" cargo build --release`.
2. Take its fingerprint: `sha256sum /path/to/pocket-tts`.
3. Add both to the server's `config.toml` and restart the server:

```toml
[voice.natural_program]
path = "/path/to/pocket-tts"
sha256 = "the 64 characters sha256sum printed"
```

At start the server reads that file, compares its fingerprint with the one you wrote, and copies it into its own
voice folder; the copy is what runs. If the fingerprint differs (the file changed, or a typing mistake), the server
refuses it, says so in its log ("the local program for the natural voice ... is not used: its fingerprint differs
..."), and goes on speaking with Piper. After a new build, write the new fingerprint. The speed check runs again for
each build. Remove the two lines to go back to the official program. The apps cannot set or change this; only the
settings file can.

## The final words of a phrase

The live words come from Vosk as you speak. When the phrase ends, the text that is sent (or put in the message box)
can come from a more careful hearing of the whole phrase:

- With **Another transcription service** chosen, the final words come from the service (the server also accepts live
  Vosk streams for this choice; audio stays on your server for those). If the service doesn't answer within about
  2.5 seconds for a short phrase (longer for a long one, at most 40), the server's own engine hears it instead and
  the service is left alone for a minute, so a computer that is switched off doesn't slow every phrase down.
- Otherwise, for English, your server hears the phrase again with **Parakeet** (NVIDIA's Parakeet TDT 110M, run by
  sherpa-onnx). It opens while you are still speaking and stays open for five minutes after the last phrase, and
  hears five seconds of speech in about half a second, even on a processor without AVX2. In our tests it made a
  third to a half of the live model's mistakes. It adds punctuation and capitals. It comes with the other English
  downloads (about 117 MB more; about 165 MB on disk and about 310 MB of memory while open).
- For other languages, or before Parakeet is downloaded, Whisper hears the phrase again if it can do so within about
  a second for five seconds of speech (up to six seconds for a long dictation). It measures its own speed and skips
  the second hearing where it can't make it; then the live words are used as before.
- Whisper and the other service get a short **vocabulary hint**: the names of your bots and computers, the app's own
  words (Tessera, sub agents, whiteboard, web view) and names and terms from what you wrote in the chat lately, at
  most 360 bytes. Whisper then spells "Grafana" or your bot's name the way your chat does. The hint is made on your
  server and only given to its own engine, or to a transcription service on your local network; never to a cloud
  service. Only your own messages count (not answers or helpers' reports), a private chat gives nothing, saved
  passwords and keys and words that look like one are left out, and an answer that only repeats the hint is thrown
  away ([SECURITY.md](SECURITY.md#speech)).
- While Parakeet is still opening, busy or unavailable, Whisper hears the phrase again instead, if it is quick
  enough here.
- One deadline covers finishing the live stream and hearing the phrase again. It starts when the app asks for the
  final words and uses the longer of the service and server budgets. If the live decoder runs out of time, the
  server stops it and the app can use the recording instead. If only the second hearing runs out of time, the live
  words stand.
- Apps that don't ask for this (older versions) get the live words at once.

What this can't fix: a voice conversation in the Android app with **Automatic** uses the phone's own recognizer,
which keeps no audio for a second hearing. Dictation there goes to your server and gets it.

## Whisper on a stronger computer

A computer with a GPU (or a recent desktop processor) hears far better and faster than a small server. Run
whisper.cpp's server there. Then choose **Another transcription service** and **Whisper on another machine** with
its address, for example `http://192.0.2.20:8178/v1` (replace `192.0.2.20` with its local address):

```sh
# whisper.cpp built with CUDA (or without, for the processor), and a model
cmake -B build -DGGML_CUDA=ON && cmake --build build -j --config Release
sh ./models/download-ggml-model.sh large-v3-turbo-q5_0
./build/bin/whisper-server -m models/ggml-large-v3-turbo-q5_0.bin \
  --host 192.0.2.20 --port 8178 --request-path /v1 \
  --inference-path /audio/transcriptions
```

It answers OpenAI-style `/v1/audio/transcriptions` requests with `{"text": ...}`. Bind it to the computer's local
address only and allow only your Tessera server through its firewall: **the service has no login.**

## Privacy

- Tessera does not keep your voice by default. The live recognizer passes audio through memory and private pipes
  only. A phrase that is heard as a recording may use a private temporary file, which is deleted right away. Audio
  never reaches a chat's history or logs. Private engines keep audio local. A cloud speech choice sends it to the
  chosen speech provider, not to the chat model. Cloud providers have their own data handling policies. Only text
  you send is kept in Tessera's chat history. If you turn on **Save audio on this server?**, what you say is kept as
  sound in your server's data folder (`voice/recordings`), also clips that go on to a speech service. A button there
  deletes them all. Turning it off doesn't.
- Spoken answers are made from the chat's text and are not stored either.
- API keys stay on your server and are never shown again.
- Service addresses cannot include URL credentials or query parameters. Put the key in its separate API key field.
  Non-local services require HTTPS, checked when selected or its address changes, and before every speech request,
  including reused model-provider addresses. An unchanged inactive service can stay saved while you turn voice off
  or choose another engine, even if that service is unavailable. Plain HTTP is limited to loopback, private LAN,
  link-local and IPv6 unique-local addresses. Single-label and `.local` names must resolve only to those addresses;
  the checked addresses are pinned for the connection. Speech requests do not follow redirects.
- Provider replies are read in bounded chunks, at most 64 KiB for transcript JSON, 16 KiB for errors and 16 MiB for
  spoken audio. Malformed or oversized replies are not used as transcripts or spoken audio. Retained recordings use
  a private atomic temporary writer with reserve checks before and during writing and before commit; failures remove
  the temporary recording.

## When something doesn't work

The two rows at the top of **Settings → Web & voice → Voice**, **Dictation** and **Talking back**, say where each
stands and have the button that gets it going.

| What you see | What it means, and what helps |
|---|---|
| Send instead of the waves | No natural voice is ready here. Choose a voice yourself ([Talk](#talk)). |
| "Needs speech files on this server" | Press **Get them**. |
| "This device can't do it offline", "No offline voice on this device" | The device has no private engine for your language. Press **Choose another way**, and take **Automatic** or **On my server**. |
| "Waiting: not enough free space" | The download would leave less than 20 GiB of the data disk free. |
| "Waiting: metered connection" | The server's connection has a data limit. **Check now**, on another connection, gets the files. |
| "Waiting: no connection to the download source" | It tries again by itself. |
| "too slow on this computer, the standard voice speaks" | The natural voice needs more than this computer has. It is checked again after a day. |
| "stopped working just now", "busy just now" | The natural voice rests for ten minutes, or longer when it happens again. Piper speaks meanwhile. |
| Names come out wrong | Write them once in the chat, or name a bot or computer so. Whisper then gets them as a [hint](#the-final-words-of-a-phrase). |
| The answer stops although nobody spoke | The microphone hears the loudspeaker or the room. Headphones help. |

## How it works (for developers)

- The client owns the conversation (`apps/tessera/ui/src/lib/voice/`, loaded only when voice is first used): a small
  state machine (`idle → listening → sending → waiting → speaking → listening…`, with a separate preparation wait
  and approval state), the engines below, sentence splitting of the streamed answer, and barge-in.
- Engines, per direction: device (Web Speech with on-device recognition only; `speechSynthesis` with local voices
  only; the Android app's native `SpeechRecognizer.createOnDeviceSpeechRecognizer` / `TextToSpeech` through the
  app's own commands) or server. For the server the client records 16 kHz mono WAV itself (no codec on the server
  needed) and detects pauses from the input level. A private server with a model for the selected language gets a
  brief chance to open the decoder before speech starts. Quiet audio is not sent while it waits. At speech onset,
  the first 100 ms chunk includes a short lead-in. Later chunks can combine up to 400 ms if a reply took longer. A
  waiting decoder gives up its slot when the server is full and a speaking device needs it. The client waits for
  local quiet and gives lists and unfinished English phrases more time. The recognizer's pause hint can support a
  complete thought, not end a phrase by itself. If streaming cannot finish with all captured sound, the whole phrase
  is transcribed as a clip instead. Older servers still use clips and any live previews they already support. With
  **Save audio on this server?** on, this client uses clips, because only those can be kept. Paid cloud choices make
  one final transcription request, never repeated paid live-word requests.
- The final hearing: `listen_end` with `refine: true` and the chat's `session` returns the service's, Parakeet's or
  the second Whisper pass's words within the bounds above (see *The final words of a phrase* and
  `Engine::listen_end`). `refined` is true when a separate final hearing supplied the words, including a configured
  service. It is false when the server hands back the live words without a separate result. The client waits up to
  50 s for the answer, then uses the clip path. The live decoder hands over the phrase's PCM (in memory, at most two
  minutes). `transcribe` takes `session` too, for the hint. A device may only name a chat it can see.
- Parakeet runs in its own low-priority subprocess of the server binary (`--tessera-final-worker`, `voice/refine.rs`
  and `voice/sherpa.rs`): it opens when an English live phrase starts, answers phrases over its pipes (a `u32`
  length and 16 kHz PCM in, a `u32` length and UTF-8 text out), and closes after five idle minutes. On Linux it
  enters the same speech sandbox as the live decoder (Landlock and a syscall filter), with read access to the files
  beside its library (onnxruntime) and its model folder only. sherpa-onnx is pinned to v1.12.34 because `sherpa.rs`
  writes that release's C config layout by offset.
- Requests: `get_voice`/`save_voice` (the choice, `VoiceConfig.engine`), `install_voice` (downloads in the
  background; progress in `get_voice`), `transcribe` (`engine` picks server/openai/openrouter/service), `speak`
  (text → `SpeechAudio`, WAV from Piper or MP3 from cloud speech), `delete_voice_recordings`.
- Talking over an answer (with microphone capture: a computer, a browser, or **On my server** on a phone). The app
  compares what the microphone carries with what the answer's own sound explains (its echo from a loudspeaker is
  learned as the answer plays). When the microphone carries clearly more, the answer is lowered to about a third
  within about half a second. If that extra sound goes on for about two thirds of a second and is still going (a
  click or a single cough is over by then), the answer stops at its exact spot and the display says Paused, as a
  person stops talking when you start. Recognized words then decide: yours end the answer and are sent, without any
  of the answer's own words. If no words confirm you within about a second and a half after the sound ends, the
  answer goes on from the same spot at its normal volume, coming up gently. That happens at most once in an answer:
  a second pause needs recognized words. Sound alone never ends an answer.
  - A noise that starts and stays (a fan switched on) cannot be told from a voice in its first second: it costs one
    pause, which ends by itself after five seconds at most.
  - In a room whose sound keeps pausing answers without ever becoming words (music, a television), the pause
    switches itself off after two such pauses and answers are only lowered, until you talk over an answer and your
    words are sent.
  - Words heard while the answer sounds count as yours only when the microphone also carried more than the answer's
    echo while they were said. When it carried nothing but the echo, no word of that phrase is taken for yours,
    however many: it is the recognizer mishearing the echo (a room's noise makes it do that), and it neither stops
    the answer nor becomes a message. A remark made just before the answer begins or right after it ends is heard
    while nothing sounds and counts as usual. A voice much quieter at the microphone than the loudspeaker cannot be
    told from the echo and has to wait for a pause; use the stop button then, or headphones.
  - Android and browser system voices have no exact pause, so with those only recognized words stop the answer. The
    Android app with **Automatic** listens with the phone's recognizer in a conversation and has no microphone level
    to compare, so there too words decide. Echo filtering applies during and just after playback, including when
    paused. Headphones help.
- Each phrase keeps its own audio while the next is captured. At two minutes a conversation splits and keeps
  listening in the same chat. Dictation stops at two minutes even on a silent microphone. Voice stays with its
  starting chat, except that the first spoken message can create that chat.
- An approval says to respond in the chat. Speech cannot answer it or send a new turn while it is pending.
- Voice can start with a short, plain opening clause at a natural break, then prepares the next sentence ahead of
  playback. The voice-only reply note asks the model for short, plain sentences. You may hear a short lead-in before
  the agent starts working. Once that step calls a tool, the current sentence can finish, but nothing else from that
  step is read. The final answer is read as it arrives. Turning voice off or changing the route stops capture on
  other connected, up-to-date devices. Server and cloud speech prepare at most one following sentence during
  playback. Interruption cancels both requests and keeps the start of the user's speech. Code blocks and tables get
  a short pointer to the chat, and links are spoken by hostname, not by their full address. Reasoning and tool calls
  themselves are not read. A longer tool run can play a short local cue in a conversation using microphone capture.
  A brief sound by itself does not make a conversation turn. These checks are not a guarantee against all microphone
  noise or speaker echoes.
- The server accepts an optional per-request device language hint. A saved language always wins, and the hint is not
  persisted. The UI supplies the device's language when no preference was saved, then the server normalizes it to
  the primary ISO code. This avoids Whisper's costly language-detection pass on English input. Older clients without
  the hint keep automatic detection.
- Cloud requests go to a fixed HTTPS address, without redirects. A clip is at most 25 MiB there, a reply is read in
  bounded pieces, and errors are cleaned of keys and addresses. Speech comes back as one MP3 for each sentence. Live
  words aren't asked of a cloud service.

### Time a conversation yourself

`apps/tessera/ui/tests/e2e/voice-bench.sh` uses a throwaway Tessera server, a scripted loopback model, and a WAV fed
into the browser's microphone graph. It needs a built `TESSERA_BIN`, `CHROMIUM`, `E2E_OUT` and `VOICE_ENGINES`. Put
the SHA-256 checked Linux x64 downloads from `voice/catalog.rs` in `VOICE_ENGINES`. Extract each program archive to
its own `whisper/` or `piper/` folder there. Keep the models, Piper voice and its JSON at the top level. Optionally
set `VOICE_WAV` to a recorded speech file, or use the built-in synthetic WAV fixture (requires FFmpeg with Flite).
Use free ports only. The script runs one browser test at a time (`HEAVY_LOCK` names its lock file).

For a small browser comparison against the mock server, use the same speech WAV and run `voice-bench` through
`tests/e2e/run.sh`. Set `VOICE_WAV` and `VOICE_BENCH_MOCK=clip` on the old client or `VOICE_BENCH_MOCK=stream` on
the new client. The scripted answer is identical, and the mock voice is a tone. This measures client timing against
a predictable recognition and synthesis fixture, not the speed or accuracy of a real recognizer or voice.

The measurements use the audio-file end, final transcription, first streamed text and the browser's `playing` event.
The last one measures browser playback, not the time a real loudspeaker becomes audible. The test also replays the
WAV across the answer to exercise interruption. It doesn't exercise room acoustics, real microphones, native Android
or any paid provider.

## Planned

- Running the server's engines on your strongest paired computer by itself. Until then, choose **Another
  transcription service** and point it at a [Whisper server there](#whisper-on-a-stronger-computer).
- OpenAI Realtime, speech to speech with the lowest delay. It needs an API key and skips your chat's model.
- More voices and languages, and a voice for each bot.
