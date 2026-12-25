**Get it:** [Windows](https://github.com/KC-ctrl095/Tessera/releases/latest/download/tessera-desktop-windows-x86_64-setup.exe) · [Android](https://github.com/KC-ctrl095/Tessera/releases/latest/download/tessera-android-arm64.apk) · Linux and Mac: one line in a terminal, under **Install** below.

## What's new in 0.3.0

Easier to start, easier to follow, and from now on updated with one press. The short version is here. The [changelog](https://github.com/KC-ctrl095/Tessera/blob/main/CHANGELOG.md) explains every change: what it is, where to find it and how to use it.

- **Updates with one press.** Open **Settings → Updates** and press **Update**: your server, your other computers and the app you hold get the new version, one after the other. If it doesn't keep running on Linux or a Mac, the one before comes back by itself.
- **Sign in to ChatGPT and Claude without a terminal.** On the first start, in **Settings → Models**, and in the chat whose sign-in ended. You sign in on OpenAI's or Anthropic's own page. Tessera never sees your password. For Claude it offers to install Claude Code, Anthropic's own program, on the computer that runs Tessera. (Tried with stand-ins for both services, not with every kind of real account. If yours doesn't work, an API key does, and please tell us.)
- **You always see what is going on.** Every chat says in one line whether it needs you, what it is doing and for how long, or how it ended, with the same words in the list, on the tab and on the phone. What needs you stands on top. Press the line of a working chat to see every step.
- **Write while it works.** No more waiting for the answer to end. The agent reads your message at its next step, within seconds, and answers without stopping its work.
- **Phones without the detours.** One press lets a phone in, and the card says who came. Swipe between chats, fill the screen with one, go back one step. What you write waits on the device until your server has it.
- **Windows and the Mac.** Claude starts there now: with the settings Tessera comes with, 0.2.0 never let it. (On Windows, say **Yes** when the setup asks **Let AI work on this computer?** Every AI that runs programs needs that.) Speech, web views and terminals work on Windows, and the window no longer hangs under the taskbar. What Tessera learns from your chats is kept without a question. For the Mac there are ready-made files: the server, the terminal and the browser.
- **Reminders that need no AI.** "Remind me every Saturday at 9 to water the tomatoes" arrives word for word and costs nothing. Once on a date, on the last day of a month or every few hours work too.
- **Many agents on a small computer.** Heavy commands wait their turn by themselves, **Stop**, pressed again, ends everything an agent started, and chats go on after a restart. In our test a swarm of agents was done in about 4 minutes instead of 10.
- **"Sign in with …" windows work in web views.** They open on top of the page, hand over and close, as in any browser.
- **Pictures, videos, tables and charts** open large, play and save properly.
- **Usage as a chart you can walk through**, from one day to years, with every day in reach.
- **Safer.** Passwords you type are hidden before anything is kept. Cards show the whole command, and what you allowed can be seen and taken back. A folder that brings its own Claude Code hooks asks you first. Some of the weak spots closed here were in 0.2.0 too, so please update. [What is covered and what isn't](https://github.com/KC-ctrl095/Tessera/blob/main/docs/SECURITY.md).

## Install

**Coming from 0.2.0 or 0.1.0?** Install this version once more as below. Your chats and settings stay. From then on it is one press.

**Windows 10 and 11:** [download the setup](https://github.com/KC-ctrl095/Tessera/releases/latest/download/tessera-desktop-windows-x86_64-setup.exe) and open it. Windows may say that it doesn't know the publisher, because the setup isn't signed yet: choose **More info**, then **Run anyway**. [Step by step](https://github.com/KC-ctrl095/Tessera/blob/main/docs/GETTING-STARTED-WINDOWS.md)

**Linux and macOS** (server and terminal; on a Linux desktop it also offers the desktop app). Paste this into a terminal. [Step by step](https://github.com/KC-ctrl095/Tessera/blob/main/docs/GETTING-STARTED.md)

```bash
curl -fsSL https://github.com/KC-ctrl095/Tessera/releases/latest/download/install.sh | sh
```

**Android:** on your phone, [download the app](https://github.com/KC-ctrl095/Tessera/releases/latest/download/tessera-android-arm64.apk) and open it. The app connects to your Tessera on a computer; it doesn't run by itself. [Step by step](https://github.com/KC-ctrl095/Tessera/blob/main/docs/PHONE.md)

**Then:** Tessera asks which AI you use. Sign in, and write your first message. To add a phone, open **Settings → Devices** and press **Add…**

For the Windows server and terminal without the app, in PowerShell:

```powershell
irm https://github.com/KC-ctrl095/Tessera/releases/latest/download/install.ps1 | iex
```

**Something doesn't work?** The [guide](https://github.com/KC-ctrl095/Tessera/blob/main/docs/GUIDE.md) has a list of what helps, and you can [report a problem](https://github.com/KC-ctrl095/Tessera/issues).

## Which file is which

You need only one of them. They are at the bottom of this page, under **Assets**.

| File | What it is |
| --- | --- |
| `tessera-desktop-windows-x86_64-setup.exe` | **Windows:** the app, complete |
| `tessera-android-arm64.apk` | **Android:** the app |
| `install.sh`, `install.ps1` | The installers used above. They download the rest |
| `tessera-linux-x86_64.tar.gz` | Linux server and terminal (Intel and AMD) |
| `tessera-linux-aarch64.tar.gz` | Linux server and terminal (ARM, such as a Raspberry Pi 4 or 5) |
| `tessera-desktop-linux-x86_64.tar.gz` | Linux desktop app |
| `tessera-windows-x86_64.zip` | Windows server and terminal, without the app |
| `tessera-macos-aarch64.tar.gz`, `tessera-macos-x86_64.tar.gz` | macOS server and terminal (Apple silicon and Intel) |
| `SHA256SUMS` | Checksums of every file |

The installers check each download against `SHA256SUMS`, and updates check the project's own signature. Every file that GitHub built also carries a record of it: `gh attestation verify <file> --repo KC-ctrl095/Tessera` shows that it was built here, from this release's source. (The Android app is built here too and gets its signature afterwards, so it has no such record under its final name.)
