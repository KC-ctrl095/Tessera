# Tessera on your phone

Good for asking from the couch, and for saying yes or no while you are out. The
phone shows the same chats as your computer, and the work goes on there when
you put the phone away.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/phone-chat-light.png">
  <img src="images/phone-chat-dark.png" width="300" alt="An answer on a phone: a drawing of a three-day bike tour and a table of rooms and trains">
</picture>

The app is a way in. Tessera itself runs on your computer, so set that up
first: [Windows](GETTING-STARTED-WINDOWS.md) or
[Linux and macOS](GETTING-STARTED.md).

- [Get the app](#1-get-the-app) and [let the phone in](#2-let-the-phone-in)
- [Use it away from home](#3-away-from-home)
- [Find your way around](#find-your-way-around)
- [When your computer is off](#when-your-computer-is-off)
- [Alerts](#alerts)
- [iPhones, and any phone without the app](#iphones-and-any-phone-without-the-app)
- [A lost phone](#a-lost-phone)
- [When it doesn't connect](#when-it-doesnt-connect)

## 1. Get the app

It runs on Android 7.0 or newer, on phones and tablets with an ARM64 processor,
which is nearly every one sold in the last years. You install it from a file
and not from an app store. There is no app for iPhones, see
[below](#iphones-and-any-phone-without-the-app).

**The easy way:** on your computer, open **Settings → Devices → Add… → Connect
an app** in Tessera and press **No app on it yet?** Point the phone's camera at
the square code that appears.

**Or on the phone itself:** open the [latest release](../../../releases/latest)
and tap `tessera-android-arm64.apk`.

Then open the file it downloads and choose **Install**. Android first asks
whether your browser may install apps. Allow it for this, and turn it off again
afterwards. Only install the file from this project's own release page.

## 2. Let the phone in

Do this at home, with the phone on the same Wi-Fi as the computer.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/pair-light.png">
  <img src="images/pair-dark.png" width="560" alt="Settings, Devices: a code to scan with the phone, and the same as eight digits">
</picture>

1. On the computer: **Settings → Devices → Add… → Connect an app**.
2. If it says "Only this computer can reach Tessera so far", press **Let other
   devices in**. On Windows a box from the firewall may appear: tick **Private
   networks** and choose **Allow**.
3. On the phone, open Tessera, press **Scan the code** and point the camera at
   the code on the computer.

**What you see:** the computer says that your phone is connected. Press
**Done**. Your chats are on the phone.

Without an app on the computer, `tessera pair` shows the same code in a
terminal.

**No camera?** Below the button on the phone are two other ways:

- **Paste a pairing link.** The computer has it under **Copy pairing link**.
- **Type the address and code.** The address looks like `192.168.1.10:7878`. It
  is the one your computer has in your home network.

A code works once, for ten minutes. Give it only to your own devices: whoever
is let in can use your chats and settings.

To add a tablet or another computer, do the same again.

## 3. Away from home

At home the phone talks to your computer over the Wi-Fi. For everywhere else,
your Tessera needs an address on the internet. It stays private. Only devices
you let in can connect, and nobody on the way can read what you send.

| | Good when | You need |
|---|---|---|
| Cloudflare | You want nothing extra on the phone | A free Cloudflare account and a web address of your own, about $10 a year |
| Tailscale | You don't want to buy an address | The free Tailscale app on the computer and on the phone, always on |

1. At home, open **Settings → Connection** and press **Set up remote access**.
2. Choose **Set it up with Cloudflare** or **I use Tailscale or my own
   tunnel**, and follow the steps. Every step is explained in
   [Reach Tessera from anywhere](REMOTE_ACCESS.md).
3. Open Tessera on the phone once while you are still at home. It learns the
   new address by itself. You don't have to let it in again.

To try it, turn the phone's Wi-Fi off and send a message.

With Cloudflare, the key your devices carry is good for a year. Tessera tells
you 30 days before it ends, and **Renew** in **Settings → Connection** gives it
another year.

## Find your way around

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/phone-list-light.png">
  <img src="images/phone-list-dark.png" width="300" alt="The list of chats on a phone. Each says in one line what it is doing, and the one that needs you stands on top">
</picture>

| To | Do this |
|---|---|
| see your chats, notes and settings | Press the three lines at the top left. The bell is there too |
| start a chat | Press the pencil at the top right. Hold it for a private chat, a note and more |
| go to another open chat | Swipe sideways |
| change what a chat may do, or its AI | Press the chat's name |
| stop it, or write while it works | As on the computer, see [Chats](GUIDE.md#chats) |
| send a photo or a file | Press the paper clip. **Take photo** is there too. From another app, press **Share**, then Tessera, then the chat. Nothing goes out until you send it |
| save a file from a chat | Press **Save**. It goes into Downloads |
| talk instead of type | See [Voice](GUIDE.md#voice) |

**On a foldable**, two chats stand side by side when it is open. Drag the grip
between them to give one more room. The button beside the X gives one the whole
screen.

**With the assistant button:** in Android's settings, under Apps → Default apps
→ Digital assistant app, choose Tessera. Then a long press on the button, or
whatever your phone uses for its assistant, starts a voice chat. The phone has
to be unlocked. Which chat it opens is under **Settings → Web & voice → Phone
assistant**.

**New versions:** **Settings → Updates → Update** brings your server up to date
and then the app. Android asks you to confirm.

## When your computer is off

Everything lives on the computer that runs Tessera. When it is off, asleep or
out of reach, the phone says **Offline**, or "Can't reach your server".

| | |
|---|---|
| Read the chats you have open | Yes, until you close the app |
| Read anything else | No. The phone keeps no copy of your chats |
| Write a message, or start a chat | Yes. It says "Message waits for the network", stays on the phone and goes out by itself |
| Write in a note you have open | Yes. It is saved to the computer when that is back |
| Get answers, alerts and reminders | No. They come when the computer is back |

What the computer was doing stops when it is switched off. The chat then says
so, and you can tell it to go on.

So leave the computer on when you want to reach it. On Windows, **Keep Tessera
running** also keeps it awake while it is plugged in, see
[Keeping it running](GETTING-STARTED-WINDOWS.md#keeping-it-running).

## Alerts

On the phone, open **Settings → Notifications** and turn on **Alerts on this
device**. Android asks whether Tessera may send notifications: allow it. **Send
a test** shows whether they arrive.

You are only disturbed when something needs you, when something you started
failed, or when you asked for it. **With the app closed, an alert can be
late,** usually by up to 15 minutes and sometimes more, because Tessera uses no
push service of Google or anyone else. Details, and what to do when none comes:
[NOTIFICATIONS.md](NOTIFICATIONS.md).

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/phone-approval-light.png">
  <img src="images/phone-approval-dark.png" width="300" alt="A card asks before files are deleted, with the exact command and the buttons Allow once, Deny and Allow in this chat">
</picture>

A card that asks you something waits for an hour. Open the alert, read what it
wants, and press **Allow once** or **Deny**.

## iPhones, and any phone without the app

There is no iPhone app. You can use Tessera in the phone's browser instead. It
is the same Tessera with the same chats. This needs:

- **a secure address** (one that begins with `https://`), so set up
  [use away from home](#3-away-from-home) first. With Tailscale, that also
  takes the command `tailscale serve --bg 7878` on the computer. A plain home
  address such as `http://192.168.1.10:7878` doesn't work in a browser.
- **browser access.** It is off until you turn it on: **Settings → Connection →
  Open Tessera in a web browser**. With Cloudflare it asks once for a second
  key, because Cloudflare lets only the apps through at first.
- **a code** from the Tessera app or the computer.

1. Open the address **Settings → Connection** shows, such as
   `https://tessera.example.com/web/`, in the phone's browser.
2. On the computer: **Settings → Devices → Add… → Connect an app**. Type the
   eight numbers into the phone.

What is different from the app:

- Alerts come only while Tessera is open in the browser, and only in browsers
  that can show them.
- Terminals, and web apps that run on your computer, open only in the apps.
- It is a little less protected. The page comes from the web address each time,
  so whoever runs that address, Cloudflare for example, could change it. While
  browser access is on, whoever finds the address sees the sign-in page, but
  only browsers you let in get further.
- Tessera's own tests use Chrome's engine and not an iPhone. If something looks
  wrong there, please [report it](../../../issues).

## A lost phone

**Sign it out at once.** On any other device of yours: **Settings → Devices**,
press the phone, then **Sign out**. In a terminal: `tessera devices` lists
them, and `tessera devices --revoke ID` signs one out. It is cut off in that
moment. Its private chats are gone, and the app on it empties itself when it
notices.

**Until then**, whoever can unlock the phone can use Tessera as you: read your
chats, write in them and allow things. So keep a screen lock on the phone.

**What was on it:** its way into your Tessera, which is worthless once you
signed it out, messages and notes that hadn't been sent yet, and files you
saved. The phone keeps no copy of your chats, and nobody can look up your saved
passwords with it. Its way in is left out of Android's backups.

**Found it again?** Let it in with a new code.

Devices you haven't used for 90 days stand in a group of their own under
**Settings → Devices**. Sign out the ones you no longer have.

## When it doesn't connect

| What you see | What helps |
|---|---|
| "Nothing answers at that address" | Is the computer on, and is the phone on the same Wi-Fi? Some guest networks keep devices apart. On Windows, see [My phone can't connect at home](GETTING-STARTED-WINDOWS.md#something-isnt-working) |
| "That code is too old or was used already" | Make a new one on the computer |
| The camera doesn't open | Press **Open app settings** and allow the camera, or type the code |
| "Can't reach your server" at home | The computer is off or asleep, or its address in your network changed. **Retry now** tries again |
| It works at home but not elsewhere | The phone hasn't been open at home since you set up remote access, or the key has run out. **Settings → Connection** on the computer says so |
| "This device was signed out" | Press **Pair again** and use a new code. Words you wrote there and never sent are shown, so you can copy them |
| "The saved server key doesn't match" | This may not be your Tessera. Check the address. After a new installation on the computer, let the phone in again with a code from the computer itself |
