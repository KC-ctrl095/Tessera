# Web views

A web view is a real Chrome tab inside Tessera. You and an agent can use the same page, and you can go on with it on
another device. This page is for everyone who opens web pages in Tessera: how to use one, how sign-ins work, and
what a web view can't do.

The page doesn't run on your phone or laptop. It runs in a browser on your Tessera server, or on a computer of yours
that allows web views, and your device shows its picture and sends your clicks and keys. So:

- **It is not your own browser.** It has a profile of its own. Your browser's passwords, sign-ins and extensions
  aren't in it.
- **Signing in counts for that computer.** A site you signed in to on the server is signed in on all your devices
  there, but not in a web view that runs on another computer.
- **There is no sound**, and a few other things are missing: [What a web view can't do](#what-a-web-view-cant-do).

Open one with **New → Web view**, or from the picture of a page in an agent's answer.

## Using a page

| You want to | Do this |
|---|---|
| Go to a page or search | Type in the address bar. It suggests pages from this tile and your bookmarks. |
| Open another tab | **New tab** in the menu (⋯), **+** in the tab strip, or Ctrl/⌘ + T. A tile holds up to 16. |
| Switch or close tabs | The strip, the button with the number of tabs on a phone, Ctrl + Tab, Ctrl/⌘ + W |
| Find words on the page | **Find in page**, or Ctrl/⌘ + F |
| Keep a page | **Bookmark this page**. Bookmarks stay on this device, up to 32 for each server. |
| Make it bigger or smaller | **Zoom** in the menu |
| Copy a link or text | Right-click or long-press it |
| Paste | Ctrl/⌘ + V, or **More → Paste** |
| Give the address to someone | **More → Copy address**, or **Share…** where your device offers it |
| Save the page | **More → Save page as PDF**, up to 16 MB. Print larger pages in your own browser. |
| Use it in your own browser | **Open in your browser** |

The shortcuts work while the page has the keyboard. If you use Tessera itself in a web browser, that browser may
keep some of them for itself.

**On a phone** the page gets a phone-sized layout and touch controls. Tap, drag, pinch and long-press act on the
page, and a swipe from the left edge goes back. The keyboard button brings up the keyboard. **More → Desktop site**
switches to the desktop layout. The site still sees desktop Chrome, not an Android browser. A site that insists on
an Android browser may behave differently.

**Uploading.** Click the site's upload button, then **Choose files** in Tessera. Only the files you pick on this
device go to that page, up to 8 files and 200 MB together, also when the page runs on another computer. A file whose
name looks like a path has to be renamed first. Cancel stops a transfer, but can't call back what the site already
received.

**Downloads** go to Tessera's own downloads folder on the computer that runs the page. What was downloaded on the
server also appears in the tile and the chat, where you can save it to your device.

## Signing in to sites

- Sign-ins with a password or code, redirects and "Sign in with …" windows work as in Chrome. Such a window opens on
  top of the page and stays connected to it (up to four on top of each other). **Back** returns to the page.
- Cookies, "remember me" and a site's saved data stay in that computer's profile when the browser or Tessera
  restarts. Chrome's usual rules apply, third-party cookies included. Tessera neither loosens nor tightens them.
  What a site keeps only until the browser closes may be gone after a restart, and a site may sign you out whenever
  it likes.
- **Security keys and passkeys don't work.** Choose the site's password, code or another way to sign in.
- **Saved passwords:** an agent can type one you saved in Tessera, only on the sites it is for, and only after the
  usual approval. It never sees the value. See [SECURITY.md](SECURITY.md#passwords-and-keys).

**When a site wants proof that you are a person**, Tessera doesn't try to get past it, and an agent has to hand the
page to you. A web view is no way around CAPTCHAs, Cloudflare's checks, an organization's device rules or other
verification. Sites can tell that the page is automated, and some refuse it.

- On the page itself: finish the check in the web view.
- If that doesn't work and the page runs on one of your computers: **More → Show on kitchen-pc's screen** (with that
  computer's name) opens it in a normal window there. Finish the check, then press **Back to the tile**. See
  [MACHINES.md](MACHINES.md#web-views-here).
- A server without a screen can't do that. Use your own browser instead.

Sign-in through a school or company portal (single sign-on) has not been tested with a real one.

## What a web view can't do

- **No sound.** The browser is muted, so a video shows only its picture. Unmuted, it would play on the computer that
  runs the page, where others could hear a private call, and not on your device. Tessera has no way yet to send a
  page's sound to you. **Open in your browser** opens the address on your device to play it there. That browser may
  need its own sign-in.
- **No camera, no microphone, no browser extensions, no keyring** and no other tie to your desktop.
- **No security keys or passkeys.**
- **Full screen inside the page** doesn't fill your device's screen as a video player would.
- **PDFs** depend on Chrome's built-in viewer. If one doesn't show, download it and open it on your device.
- **Copying from embedded pages** of another site, and from some closed-off parts of a page (closed shadow roots),
  doesn't work from the menu. Use your own browser for that.
- **Unsent forms don't survive** a restart of the browser. Tabs and their addresses do.

## Where a page runs

On the server, unless you use Tessera on a computer that allows [web views here](MACHINES.md#web-views-here): then
new ones run on that computer. The tile says **on** and the computer's name. A web view keeps its place. If that
computer goes offline, the tile says so and offers to open the page on the server instead, without the sign-ins you
had there.

The server needs Chromium, Chrome, Brave or Edge. On Linux, Tessera's installer downloads one when none is there. A
Chromium installed as a snap doesn't work. On a server with less than about 1.7 GB of memory web views start
switched off. The switch is **Settings → Web & voice → Run web views on this server?**

A browser takes memory, so Tessera stops it after 10 minutes without use and closes pages nobody looks at when
memory runs short. They open again at their last address.

**If the browser stops by itself**, the tile and the chat say so. Tessera starts it again three times, after half a
second, one second and two seconds. If it keeps stopping with less than ten quiet minutes in between, everyone has
to wait 60 seconds before the next try, agents too. Then reload the page or go on in the same tab instead of opening
more.

## What agents can do in a page

Agents use the same tabs and see the same page as you. In Default and Ask me they ask before they type into a
password field, send a form, download a file, or click something that looks like buying, sending, posting or
deleting. In YOLO they don't, except for a saved password you set to ask first. All of it:
[SECURITY.md](SECURITY.md#the-browser).

**Agents can upload files too:** up to 8 files and 16 MB together, from places on that computer they may read.
Tessera asks first, names the files, their sizes and the site, and asks again every time. In YOLO it doesn't ask,
unless the computer that runs the page does. A read-only chat can't upload. Tessera's own files, folders with keys
and sign-ins, and files that hold a saved password or something that looks like a key are refused in every mode.
**The page has the files at once and can pass them on**, before any button on it is pressed. An archive is checked
as it is, not unpacked.

### Sites on your own network

An agent that opens a private address asks first in Default and Ask me: this computer (`localhost`), private and
link-local addresses, `.local` names, and public names that lead to one of those. The card names the exact site with
its port, and **Allow … in this chat** keeps the answer for that chat only.

To skip the question in every chat, list the sites under **Settings → Web & voice → Skip prompts for these private
sites in all chats**, one exact address per line, such as `http://localhost:3000`, without a page path. Tessera's
own address stays blocked.

An address you open yourself opens without a question, and so does what a private site you opened leads to. A public
page that moves itself to a private address asks as an agent's step would, and stays where it is when no agent is at
work in its chat.

**Do not rely on a web view to isolate an untrusted site from your network.** Tessera checks the requests a tab's
page makes, redirects included, before they are sent: a public page can't use a private site's permission for
images, forms or fetches. A private page that was opened or allowed can load from other private sites through its
own private frames, as home network apps do. An address that can't be looked up is refused. But frames of other
sites and workers run in processes of their own, whose requests are not all checked, and a WebSocket may escape the
check. In a web view on one of your other computers each request isn't checked at all: there only opening a private
address asks. More: [SECURITY.md](SECURITY.md#private-addresses-and-your-network).

## Slow connections and picture quality

- A web view on the server sends pictures and can switch to video (VP8) on a slow connection. The website itself,
  its scripts and its cookies never reach your device.
- While a page moves, a slow connection gets a softer picture. When it is quiet again, your device gets a sharp one
  that fits its screen.
- **On a metered connection** it uses less data and looks softer while the page moves. A page in an agent's answer
  shows as a small picture first. Tap it for the large one.
- **Settings → Web & voice → More about web views → Picture while pages move** chooses between **Auto**, **Sharp**
  and **Smooth**.
- To send pictures only, never video, set `video = "off"` under `[browser]` in `config.toml`. The default is
  `"auto"`. Web views on another computer and devices that can't play the video always get pictures.

## How the browser runs

- **Linux:** ordinary desktop Chrome on a private display that exists only in memory. It has no access to your
  desktop or clipboard, and no display server has to be installed. Pages see Chrome's own identity. Maps and charts
  (WebGL) are drawn in software, because there is no graphics card to use.
- **Windows and macOS:** Chrome's own headless mode, also with its own identity.
- Chrome's sandbox and site isolation stay on. A page can't reach Tessera's own address, read files of the computer
  or change the browser's settings, and an agent can't read cookies.
- Files you upload are copied for the page and deleted when the browser starts the next time, because a site may
  read them later. These copies take at most 256 MB. An upload nobody finishes is dropped after an hour. An upload
  is refused when it would leave less than 20 GB of free disk space, or when the free space can't be checked.

**What was tested:** sign-ins, pop-up windows, cookies, uploads and downloads are tested with websites made for the
tests, over https and with their own profiles, on Linux. What is tested on a real Windows: [WINDOWS.md](WINDOWS.md).
