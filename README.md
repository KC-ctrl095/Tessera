# Tessera

Tessera is an AI agent you run yourself. It lives on your own computer or home
server, works on long tasks for you (code, research, the web, notes), and you
use it from a desktop app, your phone, a terminal or a browser. Every
connection is end-to-end encrypted.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/chat-light.png">
  <img src="docs/images/chat-dark.png" alt="Tessera on a computer: the list of chats, a chat at work on its plan, and beside it an answer with a chart">
</picture>

**[Install it](#install)** · **[First steps](docs/README.md)** ·
**[What's new in 0.3.0](CHANGELOG.md)** · **[Documentation](#documentation)**

## Why Tessera

- **Yours.** Chats, keys and memory stay on your hardware. Use the AI you
  already have: a Claude or ChatGPT plan, an API key, or models running on
  your own computers.
- **Made for long work.** Every step is saved as it happens. Close the app and
  the agent keeps working; open it on any device and pick up where it is.
- **Safe by default.** The AI never sees your saved passwords, risky actions
  ask you first, commands run in a sandbox on Linux, and only devices you let
  in get in.
- **Light.** One small program. No Docker, Python or Node needed, and it runs
  well on an old server or a small VM.

## A look around

### The same chats on your phone

<table>
<tr>
<td width="33%"><picture><source media="(prefers-color-scheme: light)" srcset="docs/images/phone-list-light.png"><img src="docs/images/phone-list-dark.png" alt="The list of chats on a phone. Each says in one line what it is doing, and the one that needs you stands on top"></picture></td>
<td width="33%"><picture><source media="(prefers-color-scheme: light)" srcset="docs/images/phone-approval-light.png"><img src="docs/images/phone-approval-dark.png" alt="A card asks before files are deleted, with the exact command and the buttons Allow once, Deny and Allow in this chat"></picture></td>
<td width="33%"><picture><source media="(prefers-color-scheme: light)" srcset="docs/images/phone-chat-light.png"><img src="docs/images/phone-chat-dark.png" alt="An answer on a phone: a drawing of a three-day bike tour and a table of rooms and trains"></picture></td>
</tr>
<tr>
<td valign="top"><b>Know where everything stands.</b> Each chat says in one line what it is doing, for how long, or what it needs. What needs you is on top.</td>
<td valign="top"><b>You decide.</b> Before something risky it asks, in plain words and with the exact command. Answer from the couch or on the bus.</td>
<td valign="top"><b>Everything arrives.</b> Drawings, tables, files, pictures and videos open on the phone as they do on the computer.</td>
</tr>
</table>

### Answers that show it

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/visual-light.png">
  <img src="docs/images/visual-dark.png" alt="An answer with a drawing between its paragraphs and a table below">
</picture>

Ask for a plan, a comparison or an explanation, and the answer draws what words
explain badly: charts, diagrams, a calculator with sliders, a 3D model you can
turn, or a small page made for your question. Open a drawing large, ask about
it, or save it.

### Ready in minutes, and always up to date

<table>
<tr>
<td width="50%"><picture><source media="(prefers-color-scheme: light)" srcset="docs/images/signin-light.png"><img src="docs/images/signin-dark.png" alt="The first start: connect an AI, with ChatGPT, Claude, an API key or your own computers"></picture></td>
<td width="50%"><picture><source media="(prefers-color-scheme: light)" srcset="docs/images/pair-light.png"><img src="docs/images/pair-dark.png" alt="Settings, Devices: a code to scan with the phone"></picture></td>
</tr>
<tr>
<td valign="top"><b>Bring the AI you have.</b> Sign in with your ChatGPT or Claude plan, enter an API key, or use a model on a computer of yours. Have several, and pick one for each chat.</td>
<td valign="top"><b>Let your phone in.</b> Scan the code with the app. It works once, for ten minutes. A lost phone is signed out on the same page.</td>
</tr>
<tr>
<td width="50%"><picture><source media="(prefers-color-scheme: light)" srcset="docs/images/updates-light.png"><img src="docs/images/updates-dark.png" alt="Settings, Updates: what is new in the next version, and one button"></picture></td>
<td width="50%"><picture><source media="(prefers-color-scheme: light)" srcset="docs/images/usage-light.png"><img src="docs/images/usage-dark.png" alt="Settings, Usage: a month of use by model as a chart"></picture></td>
</tr>
<tr>
<td valign="top"><b>Update with one press.</b> The page says what is new and updates your server, your other computers and the app you hold.</td>
<td valign="top"><b>See what you use.</b> From one day to years, by model, with what it would cost at API prices and what is left of your plan.</td>
</tr>
</table>

## Install

This page describes 0.3.0. The links give you the newest version that is on the
[releases page](../../releases/latest).

**Windows 10 and 11:** [download the setup](../../releases/latest/download/tessera-desktop-windows-x86_64-setup.exe)
and open it. Windows may say it doesn't know the publisher, because the setup
isn't signed yet: choose **More info**, then **Run anyway**.

**Linux and macOS:** paste this into a terminal.

```bash
curl -fsSL https://github.com/KC-ctrl095/Tessera/releases/latest/download/install.sh | sh
```

**Android:** install `tessera-android-arm64.apk` from the
[latest release](../../releases/latest). The app connects to a Tessera on one of
your computers; it doesn't run one itself.

**Then:**

1. Tessera asks which AI to use. Sign in or enter a key.
2. Write your first message. New chats work in a folder of their own, called
   `Tessera`, in your home folder.
3. For your phone, open **Settings → Devices**, press **Add…** and scan the
   code.

Step by step, with what you will see: [Windows](docs/GETTING-STARTED-WINDOWS.md) ·
[Linux and macOS](docs/GETTING-STARTED.md) · [your phone](docs/PHONE.md).

The installer checks every download against the release's checksums and puts
everything in your home folder. Nothing is opened to your network or the
internet unless you choose it. For the Windows server and terminal without the
app, in PowerShell:

```powershell
irm https://github.com/KC-ctrl095/Tessera/releases/latest/download/install.ps1 | iex
```

**Have an older version?** Install it once more: your chats and settings stay.
From 0.3.0 on it is one press in **Settings → Updates**.

## In a terminal

```bash
tessera                          # chat in this terminal
tessera pair                     # add a phone or another computer
tessera run "summarise this folder"
tessera setup                    # change the setup any time
tessera update                   # get the newest version
```

## What it can do

- **Work on long tasks.** Give it a goal, and it plans, works through the steps
  and checks the result. Write to it meanwhile: it reads your message at its
  next step.
- **Code:** read, edit and search code, run commands, and split work across
  helpers that run in parallel.
- **Browse with you:** a shared browser on your computer and phone. The agent
  hands a page over when only you can act on it, like a sign-in.
- **Show you things:** drawings, whiteboards, notes you edit together, and files
  sent to your phone.
- **Remember:** what it learns about you and your projects, and procedures
  that worked. You can see and change all of it.
- **Remind and repeat:** reminders that come word for word without any AI, and
  tasks that run on a schedule.
- **Bots:** assistants with a name, a job and a memory of their own.
- **Your other computers:** let agents build and test on another machine,
  only in the folders you allow.
- **Listen and talk:** dictate a message, or have a conversation. Speech stays
  on your device or your server unless you choose a cloud voice.

The [guide](docs/GUIDE.md) shows how to do each of these.

## Security

- Devices pair once and talk to your server end-to-end encrypted, even
  through a tunnel or proxy.
- Passwords and keys live in a vault on the server. A command gets one only
  when it names it, and secret values are removed from everything the model
  reads.
- On Linux, the agent's commands run in a sandbox that can't see Tessera's own
  keys, chats or settings. Windows and macOS have no sandbox yet, so commands
  ask first.
- Your Claude plan is used only through your own, unmodified Claude Code.
- Updates are signed, and every computer checks the signature before it
  installs one.

What is covered and what isn't: [docs/SECURITY.md](docs/SECURITY.md). To report
a vulnerability, see [SECURITY.md](SECURITY.md).

## Platforms

| | Server and terminal | App |
|---|---|---|
| Linux (x86_64, ARM64) | Yes | Desktop app on x86_64 |
| macOS (Apple silicon, Intel) | Yes (`tessera serve`, no background service yet) | Browser |
| Windows 10 and 11 (x86_64) | Yes | Desktop app |
| Android 7.0+ (ARM64) | No | Android app |
| Any browser | No | Yes, once you turn on browser access in Settings |

On Windows and macOS each version is tried automatically, on real computers at
GitHub. Few people have used it there so far: please [tell us](../../issues)
what doesn't work.

## Documentation

| I want to | Read |
|---|---|
| install it and get a first answer | [Windows](docs/GETTING-STARTED-WINDOWS.md), [Linux and macOS](docs/GETTING-STARTED.md), [your phone](docs/PHONE.md) |
| know what it can do, and how | [Guide](docs/GUIDE.md), or the short [How do I …?](docs/help/how-do-i.md) |
| see what changed | [Changelog](CHANGELOG.md) |
| keep it up to date | [Updates](docs/UPDATES.md) |
| reach it away from home | [Remote access](docs/REMOTE_ACCESS.md) |
| know what protects me | [Security](docs/SECURITY.md), [privacy](PRIVACY.md) |
| change every setting | [Configuration](docs/CONFIGURATION.md) |
| see how it is built | [Architecture](docs/ARCHITECTURE.md), [protocol](docs/PROTOCOL.md) |

All pages, sorted by topic: [docs/README.md](docs/README.md).

## Build from source

You need Rust 1.88 or newer and Node.js 22.12 or newer.

```bash
git clone https://github.com/KC-ctrl095/Tessera
cd Tessera
sh scripts/install.sh
```

To build by hand, run the checks, or build the apps, see
[CONTRIBUTING.md](CONTRIBUTING.md) and [docs/TESTING.md](docs/TESTING.md).

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md)
explains how to build, test and send a change. Please report security
problems privately, as [SECURITY.md](SECURITY.md) explains.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

Tessera comes with no warranty. Its agents act on real computers, accounts
and data, and what they do is your responsibility ([terms](TERMS.md)).
Tessera has no telemetry ([privacy](PRIVACY.md)). It is an independent
project, not affiliated with Anthropic, OpenAI or any other company whose
service it works with.
