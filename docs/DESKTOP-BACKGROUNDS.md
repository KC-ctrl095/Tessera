# Desktop backgrounds and Linux rendering

Appearance no longer offers backgrounds or See through: the look is opaque. At start the desktop app switches a saved See through choice off once (`src/lib/prefs.ts`), so no window stays transparent without a way back. The native capability below stays for now.

The normal background remains opaque. The optional See through setting only enables native alpha pixels. The UI must also make its own root/background layers translucent for the desktop to show through. It must keep text and controls opaque enough to read.

## Native API

`window_effects` returns `{ "seeThrough": true, "on": false }` on a supported desktop before opt-in. `seeThrough` is capability, `on` is the currently applied choice. `set_see_through({ on: true })` applies and saves the choice. Both commands are restricted to the main app page. Browsers and older shells return `null` through the optional bridge wrappers `windowEffects()` and `setSeeThrough(on)` in `src/lib/native.ts`.

The device-local choice is saved in `window-effects.json` beside the app's other settings. It defaults off. Main-window alpha support is configured before window creation on Linux and Windows only. Disabling the option restores the previous opaque native background and clears any Windows backdrop. Other windows and phones are unchanged.

### Linux

The main window gets an RGBA visual and WebKitGTK receives a transparent background when the option is on. This is real compositor transparency, not a screenshot of the desktop. The app does not read other windows or the clipboard to implement it.

Web CSS `backdrop-filter` can blur the app's own content, not pixels in other windows. Blur behind the whole native window must be provided by the compositor. On compositing desktops without such an effect, the window can be see-through without being blurred. The capability reports alpha/compositing support, not whether a user has configured compositor blur.

For current Lua-configured Hyprland, with global decoration blur already enabled, an example rule is

```lua
hl.window_rule({
    name = "tessera-see-through",
    match = { class = "^(dev[.]tessera[.]app|tessera-desktop|tessera-app|Tessera)$" },
    no_blur = false,
})
```

Use the exact app class reported by the compositor if a package names it differently. Do not force window opacity, `force_rgbx`, or a no-blur rule for Tessera. An opaque app background still stays opaque when See through is off. Older Hyprland releases use a different rule syntax. Follow the [window rule documentation for the installed version](https://wiki.hypr.land/configuring/core/rules/window-rules/). Tessera never edits the compositor configuration.

### Windows

Windows 11 22H2 and newer use DWM Acrylic through Tauri window effects. Earlier Windows 11 uses Mica. Windows 10 is not advertised as supported because its Acrylic path has known drag/resize costs. The OS composes the backdrop, with no wallpaper capture or continuously refreshed background image in JavaScript.

## Renderer recovery

NVIDIA driver major 560 and newer no longer force software painting simply because the NVIDIA module is present. The app checks twelve animated frames, including a blurred layer, in an ephemeral renderer subprocess before opening the app profile. A fatal compositor protocol error in this subprocess cannot take the main app with it. A failed direct-buffer check first tries accelerated shared buffers, then the compatibility renderer.

A late WebKit crash relaunches once using the compatibility renderer. Failed choices are remembered in `renderer-fallback` for that driver version and display backend. A driver update retries the fast path. Manual `TESSERA_WEBKIT_DMABUF=1`, `WEBKIT_DISABLE_DMABUF_RENDERER`, shared-buffer/compositing and NVIDIA explicit-sync overrides take priority over automatic selection and recovery. No look or visual effect is removed to compensate for the software path.
