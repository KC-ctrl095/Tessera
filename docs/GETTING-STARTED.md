# Getting started on Linux and macOS

On Windows, read [Getting started on Windows](GETTING-STARTED-WINDOWS.md)
instead. The phone app, use away from home and iPhones are in
[Tessera on your phone](PHONE.md).

This page goes from one command to the first answer. You type two or three
lines, and the rest are questions with a suggested answer.

**What you need**

- A computer with 64-bit Linux or macOS. To reach Tessera from your phone at
  any time, take one that stays on.
- An AI, because Tessera has none of its own: a ChatGPT plan (Plus or Pro), a
  Claude plan (Pro or Max), a key from an AI service, or a model that runs on a
  computer of yours.
- A terminal, the window you type commands into. Many Linux desktops open it
  with Ctrl+Alt+T. On a Mac, press Command+Space and type "Terminal".

**What you get**

| | Linux | macOS |
|---|---|---|
| Runs in the background by itself | Yes, with systemd | Not yet. A terminal window stays open |
| Desktop app | Yes, on Intel and AMD computers | Not yet. Use [a browser](#on-a-mac) or the terminal |
| Chat in the terminal | Yes | Yes |
| Phone app, browsers on other computers | Yes | Yes |
| Commands of the AI are fenced in | Yes, unless the system doesn't allow it | No. It asks you before each command and edit |

On a Mac this version was tried automatically, on real Macs at GitHub, and not
yet by people. If something doesn't work there, please
[report it](../../../issues).

## 1. Install

Paste this line into the terminal and press Enter:

```bash
curl -fsSL https://github.com/KC-ctrl095/Tessera/releases/latest/download/install.sh | sh
```

It downloads Tessera, compares the download with the release's checksums, and
puts it into your home folder. Tessera itself needs no administrator password.
If you like to read a script before you run it:
[install.sh](../scripts/install.sh).

**What you see:** one line for each thing it did, such as

```
  ✓ Tessera 0.3.0  ~/.local/bin/tessera · linux-x86_64 · checksum verified
  ✓ Desktop app  ~/.local/bin/tessera-desktop · in your app menu
  ✓ Browser for web views  /usr/bin/chromium
```

**What it may ask.** Enter means yes.

| Question | What it is for |
|---|---|
| "The desktop app needs WebKitGTK 4.1 (a system library). Install it?" | It asks for your password, because this belongs to the whole system. If you say no, everything but the desktop app works |
| "Web views (and the agent's browser) need a browser. Download one?" | It comes up when it finds no Chrome, Chromium, Brave or Edge. The AI needs one to use websites. This is Google's Chrome for Testing, about 170 MB, and it goes into your home folder |
| "It needs a few system libraries … Install them?" | They belong to that browser. It asks for your password |
| "Set it up now?" | Press Enter. Step 2 begins |

On a small computer (under about 2 GB of memory, or little free disk space) the
suggested answer about the browser is no. On a Mac it uses a Chrome, Chromium,
Brave or Edge you have, and never downloads one.

**When there is no ready-made Tessera for your computer**, the installer says
so and builds it from the source. That takes much longer. It asks before it
installs Rust, the language Tessera is written in (about 1.5 GB in your home
folder).

## 2. The setup

The setup opens in the same window. Choose with the arrow keys and Enter. The
suggested answer is marked, and Esc skips a step. Nothing you choose here is
final: `tessera setup` opens it again at any time.

### Choose your AI

It looks for an AI on this computer and in your home network, and then asks
**How should Tessera get its AI?**

| Choose | What happens |
|---|---|
| Claude · your Pro or Max plan | It offers to install Claude Code, Anthropic's own program, and then starts its sign-in |
| ChatGPT · your Plus or Pro plan | Your browser opens OpenAI's sign-in page. Without a browser here, it shows an address and a code to type in on any device |
| An API key | Pick the service and paste the key. It doesn't show on the screen |
| AI on your own computer | For llama.cpp, Ollama or LM Studio. Start it first. When it is running already, it stands in the list by its name |
| Skip for now | You can look around, but nothing answers yet |

The sign-ins haven't been tried with every kind of account. If yours doesn't
work, use an API key, and please [report it](../../../issues).

**What you see at the end:** "New chats use …", with the name of the model.

### Say where you'll use it

**Where will you use Tessera?**

- **At home** is the suggested answer. This computer and the devices in your
  home network can connect, once you let each of them in with a code.
- **At home and away** also sets up a way in from elsewhere. It takes longer
  and has steps outside of Tessera. You can do it later:
  [Reach Tessera from anywhere](REMOTE_ACCESS.md).
- **Only on this computer** keeps everything else out.

### Keep it running

**Linux:** choose **Yes, keep it running**. Tessera starts now and with the
computer, and your phone can always reach it. It then asks whether it should
also run when you are logged out. Say yes on a computer that nobody sits at,
such as a small home server.

**macOS:** Tessera can't do this by itself yet, and the setup says so. Open a
second terminal window, type this, and leave the window open:

```bash
tessera serve
```

It says where it listens, and shows a code for your first device. Close the
window, or press Ctrl+C in it, to stop Tessera.

### Connect your phone

**Connect your phone now?** Choose **Show the code to scan**. The terminal
draws a square code. If it doesn't fit, make the window taller or the letters
smaller.

1. Get the app on your phone, see [PHONE.md](PHONE.md#1-get-the-app).
2. Tap **Scan the code** in it and point the camera at the code.

**What you see:** the terminal says "Paired" and the name of your phone. The
code works once and for ten minutes. The link below it holds the same, so don't
pass it on.

On a Mac this step waits for `tessera serve`. When that runs, type
`tessera pair` in the first window. Later, and on Linux too, `tessera pair`
shows a new code whenever you want to add a device, and
`tessera pair --browser` lets the browser on this computer in.

At the end the setup shows what is ready and what isn't, in one list.

## 3. The first answer

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/chat-light.png">
  <img src="images/chat-dark.png" alt="Tessera on a computer: the list of chats, a chat at work on its plan, and beside it an answer with a chart">
</picture>

**In the desktop app (Linux):** open **Tessera** from your app menu. It asks
**Where should Tessera run?** and has found the one you set up: press **Connect
to it**. If you skipped the background step, the button says **Start Tessera
here**.

**In the terminal:** type `tessera` in the folder you want to work in.

**On a Mac:** in the terminal, or in [a browser](#on-a-mac).

Then ask for something, for example:

> Write a shopping list for a vegetable soup for four people, sorted the way
> a store is.

**What you see:** the line above the answer says what it is doing. The answer
appears word by word. When the AI wants to change something that matters, a
card asks you first. Press **Allow once** if you agree and **Deny** if you
don't.

That is all you need. The [guide](GUIDE.md) shows what else you can do.

## What keeps you safe

- **Nothing gets in without a code.** Every device is let in once, by you, and
  everything between it and Tessera is encrypted from end to end. Nothing is
  open to the internet unless you set that up.
- **It asks first.** New chats ask before risky actions. You can make a chat
  more careful or freer, see [What it may do](GUIDE.md#what-it-may-do).
- **On Linux** the commands of the AI are also fenced in: they can't see
  Tessera's own files and saved passwords. `tessera setup security` says
  whether that works on your system.
- **macOS has no such fence.** A command you allow there can reach everything
  your account can, Tessera's keys and chats included. So the AI asks you
  before every command and every edit. Read the card before you press Allow
  once.

## On a Mac

There is no Tessera app for macOS yet. You chat in a browser, in the terminal
or on your phone. To use Tessera in the browser on the Mac itself:

1. Type `tessera serve` in a terminal window, and leave that window open.
2. Open another terminal window and type:

   ```bash
   tessera pair --browser
   ```

   Your browser opens <http://localhost:7878/web/>, and the terminal shows a
   code.
3. Type the code on that page.

The browser stays signed in, and shows up in **Settings → Devices**. The
command also turns on **Settings → Connection → Open Tessera in a web
browser**, where you can turn it off again. From another computer the web app
opens only over a secure address (https), see
[Use Tessera in a web browser](REMOTE_ACCESS.md#use-tessera-in-a-web-browser).

While `tessera serve` isn't running, `tessera` still works in the terminal.
Your phone and the browser can't connect then, and scheduled tasks wait.

**Stop** ends a command with everything it started. On a Mac two things go on:
a program that detaches itself on purpose, as some background services do, and
what a command that is already over left running. End them in Activity Monitor.

## When something doesn't work

| What you see | What helps |
|---|---|
| `tessera: command not found` | The installer's folder isn't known to your terminal yet. Log out and in again. Until then, type `~/.local/bin/tessera` |
| "Downloading needs curl" | Install it with your package manager, on Debian and Ubuntu `sudo apt install curl` |
| It stopped with an error | The end of `~/.cache/tessera/install.log` says why. You can run the same command again |
| "This machine doesn't use systemd" | Tessera can't start by itself here. Keep `tessera serve` running, or start it the way your system starts its other programs |
| "Other devices can't reach this server yet" | Only this computer is allowed so far. Run `tessera setup devices` and choose **At home** |
| The phone finds nothing at home | Is it on the same Wi-Fi? A firewall on the computer may be in the way. Let it accept connections on port 7878 from your home network |
| Nothing answers in a chat | No AI is connected yet. Run `tessera setup models` |

`tessera doctor` prints the folders and settings in use. More:
[When something is wrong](GUIDE.md#when-something-is-wrong).

## New versions

When there is one, **Settings → Updates** in an app shows it, and **Update**
installs it. In a terminal: `tessera update`. If your version is older than
0.3.0, run the install command from step 1 once more. Your chats and settings
stay. More: [UPDATES.md](UPDATES.md).

## Removing it

1. On Linux, `tessera service uninstall` stops Tessera and takes it out of what
   starts with the computer. On a Mac, close the window with `tessera serve`.
2. Delete `~/.local/bin/tessera` and, on Linux, `~/.local/bin/tessera-desktop`
   and `~/.local/share/applications/tessera.desktop`.
3. Your chats, notes, settings and saved passwords are still there, in case you
   come back. [Where things are](CONFIGURATION.md#where-things-are) names the
   folders. Delete them only when you are sure, because nothing brings them
   back. On Linux the desktop app keeps a little more in
   `~/.local/share/dev.tessera.app`, and a browser Tessera downloaded is in
   `~/.local/share/tessera-browser`.

The folder `Tessera` in your home folder holds what the AI made for you. It is
yours to keep.
