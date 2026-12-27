# Getting started on Windows

This guide walks you through running Tessera on your Windows PC and using it
from your phone. You don't need to know anything technical: each step says what
you'll see and what to click. It takes about 15 minutes.

**What you need**

- A PC with Windows 10 (version 1809 or newer) or Windows 11 that you can leave
  switched on.
- An AI account. A ChatGPT Plus or Pro plan is the easiest. A Claude Pro or Max
  plan works too. Step 3 says how.
- If you want Tessera on your phone too, a phone with Android 7.0 or newer. For
  an iPhone, see [PHONE.md](PHONE.md#iphones-and-any-phone-without-the-app).

## 1. Install Tessera

1. [Download the setup](../../../releases/latest/download/tessera-desktop-windows-x86_64-setup.exe).
   It is called `tessera-desktop-windows-x86_64-setup.exe` and lands in your
   Downloads folder.
2. Open it. Windows may stop you with **Windows protected your PC**. It says
   that about every program it can't tell the maker of, and Tessera's setup
   isn't signed yet. So check first where the file came from. If it came from
   the link above and you trust it, choose **More info**, then **Run anyway**.
3. Click **Next** or **Install** until it is done. This part needs no
   administrator password, and nothing else has to be installed.
4. The setup asks **Let AI work on this computer?** Choose **Yes**, then
   **Yes** again when Windows asks for permission. Claude needs this, and so
   does every AI that runs programs for you. New chats still ask you before
   each command. With **No** you can chat with ChatGPT, an API key or a local
   AI, and Tessera asks again when an AI needs it. (Windows lists it as Tessera
   Guard: a small service that makes sure the Stop button really stops what an
   AI started.)
5. Choose **Finish**. If Tessera doesn't open, find **Tessera** in the Start
   menu.

If Windows says that **Smart App Control** blocked it, don't turn that
protection off. Tessera can't run on this PC until its setup is signed. You can
run it on another computer and use it from this one
[in a web browser](REMOTE_ACCESS.md).

## 2. Start Tessera on this PC

Tessera asks **Where should Tessera run?**

1. Leave **Keep Tessera running: start it when I sign in to Windows** ticked.
   It then runs in the background, even with its window closed, and the PC
   doesn't go to sleep while it is plugged in. So your phone can always reach
   it. The screen still turns off as usual.
2. Click **Start Tessera here**. The first time can take a minute. Then the
   next page comes by itself.

You can change the first choice later: **Settings → Devices**, then this PC.

## 3. Connect an AI

Tessera needs an AI to answer you. One is enough, and you can change it any
time.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/signin-light.png">
  <img src="images/signin-dark.png" width="420" alt="The first start: connect an AI, with ChatGPT, Claude, an API key or your own computers">
</picture>

**ChatGPT (easiest):** next to **ChatGPT**, click **Sign in**. Your web browser
opens. Sign in to ChatGPT there. Tessera comes back by itself, and your first
chat is there. If it doesn't come back, click **Use a code instead**, open the
sign-in page and type in the code.

**Claude:** Tessera uses your plan through Anthropic's own program, Claude
Code.

1. Next to **Claude**, click **Sign in**.
2. If it says that Windows has to let AI run programs on this computer, click
   **Allow** and answer Windows with **Yes**. You did this already if you chose
   **Yes** in step 1.
3. Click **Install Claude Code**, unless it began by itself. That runs
   Anthropic's own installer.
4. Click **Open sign-in page** and sign in there. If the page gives you a code,
   copy it, come back and click **Paste code**. Your first chat opens.

The sign-ins haven't been tried with every kind of account, and Claude's not yet
on Windows 10 or 11. If yours doesn't work, use an API key, and please
[report it](../../../issues).

**Something else:** under **API key** you can enter a key from an AI service
you pay by use, and under **Your own computers** the address of an AI that runs
at home.

**Not now** lets you look around first. The empty chat then has a button
**Connect an AI** that leads back here.

## 4. Your first chat

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/chat-light.png">
  <img src="images/chat-dark.png" alt="Tessera on a computer: the list of chats, a chat at work on its plan, and beside it an answer with a chart">
</picture>

Type something in the box and press Enter, for example:

> Plan a vegetable bed of two by three meters. What do I plant in which month?

The line above the answer says what the AI is doing. Under the box you find
**Take the tour**, a short round through Tessera, and what leads to your other
devices and to your safety. All of it is in Settings too, whenever you want it.

Files the AI makes for you are in a folder called **Tessera** in your user
folder. The [guide](GUIDE.md) shows what else you can ask for.

## 5. Let your phone in

Put the app on the phone first: [PHONE.md](PHONE.md#1-get-the-app) says how. Do
the rest at home, with the phone on the same Wi-Fi as the PC.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/pair-light.png">
  <img src="images/pair-dark.png" width="560" alt="Settings, Devices: a code to scan with the phone, and the same as eight digits">
</picture>

1. On the PC, open **Settings → Devices → Add… → Connect an app**.
2. Click **Let other devices in**. When Windows asks about Tessera, tick
   **Private networks** only, and click **Allow**. If you clicked Cancel by
   mistake, see [Something isn't working](#something-isnt-working).
3. A square code appears. Open the Tessera app on your phone, tap **Scan the
   code** and point the camera at it.

Done. Your chats show up on both. You can add another phone or a tablet the
same way.

**Away from home too?** Tessera can set up a private, encrypted way in through
Cloudflare. For that you need a free Cloudflare account and a web address of
your own, about $10 a year. Open **Settings → Connection → Set up remote access
→ Set it up with Cloudflare** and follow the steps, or read
[Reach Tessera from anywhere](REMOTE_ACCESS.md) first. You can do this any time
later. Your phone learns the new address by itself: open Tessera on it once
while it is at home.

## Staying safe

**On Windows, Tessera can't fence off the commands the AI runs.** They run with
your own rights, like a program you started yourself. A command you allow can
reach everything your account can, Tessera's own keys and chats included.

That is why chats here are on **Ask me**: before the AI changes a file or runs
a command, a card in the chat shows exactly what it wants to do.

- **Allow once**: do it this one time.
- **Allow … in this chat**: do this kind of thing in this chat without asking
  again. The button says what it covers.
- **Deny**: don't do it. The AI will try another way or ask you.

If you don't understand a command, click **Deny** and ask the AI what it does.
You can give it more freedom in **Settings → Privacy & safety**, but on Windows
"Ask me" is the safe choice.

Your passwords and keys stay on your PC, everything between your phone and your
PC is encrypted, and only devices you let in can connect.

## Keeping it running

- **Leave the PC on and plugged in.** You can close the Tessera window: it goes
  on in the background.
- **After a restart, sign in to Windows once.** Tessera starts when you do. You
  can lock the PC again right away.
- **Windows updates** restart the PC at night. So that Tessera comes back by
  itself, open Windows' own Settings → Accounts → Sign-in options, and turn on
  **Use my sign-in info to automatically finish setting up after an update**.
- **Laptops:** on battery, Windows lets the PC sleep as usual, and closing the
  lid puts it to sleep. Keep it plugged in and open, or set "When I close the
  lid" to "Do nothing" in Control Panel → Power Options.
- **Remote access through Cloudflare** needs a new key once a year. Tessera
  reminds you, and **Settings → Connection** has a **Renew** button. Your phone
  needs nothing.
- If something goes wrong inside Tessera, it starts itself again within a few
  minutes.

## Something isn't working

**My phone can't connect at home.** Is the PC on and signed in? Is the phone on
the same Wi-Fi? Is **Allow other devices on the network** on, in **Settings →
Connection**? Then check two things in Windows:

1. Windows Settings → Network & internet → your Wi-Fi (or Ethernet) → **Network
   profile type** must be **Private network**.
2. Open the Start menu, type **Allow an app through Windows Firewall** and open
   it. Click **Change settings**, find **tessera.exe** in the list, tick
   **Private**, and click **OK**. This also undoes a Cancel in the firewall's
   question.

**My phone can't connect away from home.** Either remote access isn't set up
yet (step 5), or the phone hasn't been open at home since then, or the PC is
asleep or off. **Settings → Connection** shows whether the way in is connected,
and whether its key needs renewing.

**The Tessera window says it can't connect.** If there is a button **Start it
again**, click it. Otherwise restart the PC and sign in. If that doesn't help,
the reason is at the end of the file `%APPDATA%\tessera\logs\tessera.log`. To
open it, press Windows key + R, paste that line and press Enter.

**An AI can't run programs.** Click **Allow** where Tessera offers it, in the
app on this PC, and answer Windows with **Yes**.

**Nothing here helps?** [Report it](../../../issues) with the last lines of
that file. Read them first, and take out names, addresses and anything private.
A test installs, uses, updates and removes Tessera on a Windows Server before a
version comes out. It can't show everything, such as a laptop on battery or how
Windows judges the download. So reports help.

More about Tessera on Windows, for people who like details:
[WINDOWS.md](WINDOWS.md).

## New versions

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/updates-light.png">
  <img src="images/updates-dark.png" width="560" alt="Settings, Updates: what is new in the next version, and one button">
</picture>

When there is a new version, **Settings → Updates** says so and shows what is
new. Click **Update**. Tessera closes for a moment and opens again by itself,
with your chats and settings as they were. Your phone gets its new app on the
same page, in the Tessera app there.

To have it done for you while nothing is running, turn on **Install them at
night**.

If your version is older than 0.3.0, it can't do that yet. Download the setup
from step 1 once more and open it. More: [UPDATES.md](UPDATES.md).

## Removing Tessera

1. Open Windows Settings → Apps → Installed apps → **Tessera** → **Uninstall**.
   This stops Tessera and takes it out of the programs that start with Windows.
2. It asks **Remove Tessera Guard too?** Choose **Yes**, unless somebody else
   uses Tessera on this PC, and answer Windows with **Yes**.

Your chats and settings stay in the folder `%APPDATA%\tessera`, in case you
install it again. Delete that folder to remove them for good.
