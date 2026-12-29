**Get it:** [Windows](https://github.com/KC-ctrl095/Tessera/releases/latest/download/tessera-desktop-windows-x86_64-setup.exe) · [Android](https://github.com/KC-ctrl095/Tessera/releases/latest/download/tessera-android-arm64.apk) · Linux and Mac: one line in a terminal, under **Install** below.

## What's new in 0.3.2

A small version. It repairs what went wrong and changes nothing else. Some of the repairs are about security, so please take it. The [changelog](https://github.com/KC-ctrl095/Tessera/blob/main/CHANGELOG.md) explains every change.

- **Security: a tap in a page that an agent shows can't allow a command.** On a phone, **Allow once** on a card below it could come under your finger just then and take the tap.
- **Security: what a project's Claude skills start is shown** before you allow its setup, also where its files hid it. And deleting by way of a linked folder asks first.
- **An agent that wants to change a file outside the chat's folder asks**, also through a link or with `..` in the path. Before, it was refused without asking you, so you couldn't allow it.
- **A press on a chat never takes another one away.** It opens beside those that are open, or alone in front of them where there is no room.
- **Back closes what was opened last**, never the chat beside it, and it no longer brings back every chat you closed, one by one.
- **Writing on a tablet:** while its keyboard is open, the chat you write in has all the height that is left.
- **A chat stays where you were reading** while another one is in front of it.
- **What you send stays in view.** On an unfolded phone with its keyboard open, or in a small tile, the chat could be empty until the answer began.
- **An answer is followed again from its last line on.** Scrolled down to it by hand, a phone's chat mostly stood still while the answer went on below.
- **A press on a card counts**, also when a new line moves the card away at that very moment.
- **A picture in the message box opens by a click**, right up to its X.
- **Search finds what is there, the first time too.** On a slow disk the first search after a start could say "No results" although there were many.

## What 0.3.1 brought

The same Tessera, faster and lighter everywhere. This is for you if you come from 0.3.0 or an older version.

- **Phones: take this one soon.** A message that waited for the network kept the phone's processor at full speed until it was sent, and whoever had never touched a notification setting got no alerts once the app was away for a while. Both are repaired.
- **A chat that waits for long work says so, and goes on.** While a training or a download runs for hours, the list and the chat say what it waits for and when it looks again. When the work is over, it goes on by itself.
- **A page you swipe on a phone glides to its place.** It used to jump the last third of the way, and so did everything else that moves by itself in the app.
- **Claude answers sooner.** Claude Code gets ready while you write, not only after you press send. In our test the first word came after 0.6 seconds instead of 1.4.
- **The app opens sooner**, above all on a slow phone or a slow line. With a phone's network the newest message was there after 0.9 seconds instead of 1.7, and a start needs a third of the data.
- **The server starts at once**, however many chats it holds. With 22,600 chats on a slow disk the first start took 79 seconds in our test. Now it takes 4, and every later one less than one.
- **Long chats stay quick.** Scrolling up through thousands of messages takes a third of the time and doesn't jump while you read. An answer that is being written costs a phone up to 70 percent less work, so a battery lasts longer.
- **Many agents cost the server much less.** One step of an agent takes 40 percent less work. Twelve long chats at once keep their pace, where they slowed down to a sixth of it in our endurance test.
- **Long Claude chats use up a plan more slowly**, by about a quarter in our test chat of 60 turns.
- **About sixty small things repaired** that eight testers found: chats that stay where they are, lists that are right after a gap in the connection, steps that say what really happened.

## Install

**You have 0.3.0 or 0.3.1?** Open **Settings → Updates** and press **Update**. That is all.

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
