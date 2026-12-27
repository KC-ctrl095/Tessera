// The video player in the chat, the same on every device. Before it plays: the picture,
// a play button and the length. While it plays: one row of controls that fades and comes
// back with a tap or the mouse. Full screen is the browser's own on this box (the apps
// hide the system's bars); where a page may not do that, the box fills the window. Its
// buttons are the picture viewer's there, in the same place (lib/viewRoom.ts).
import { Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, useContext, type JSX } from "solid-js";
import { clock } from "../../lib/mediaFacts";
import { isDesktopApp, native } from "../../lib/native";
import { clamp, lsGet, lsSet, touchUi } from "../../lib/util";
import { roomFor, screenOf } from "../../lib/viewRoom";
import { VisualPlacement } from "../../lib/visuals";
import { Icon, Tessellate } from "../icons";
import { useBackToClose } from "../primitives";
import { Ring, Scrub, Sign, alone, faster, release, seeker } from "./MediaControls";
import "../../styles/viewer.css";

const HIDE_MS = 2600;
const DOUBLE_MS = 300;
const JUMP = 10;

// How loud: the same for every video here, and the next time.
const SOUND = "tessera.videoSound";
const [sound, keepSound] = createSignal(lsGet(SOUND, { volume: 1, muted: false }));
const setSound = (s: { volume: number; muted: boolean }) => { keepSound(s); lsSet(SOUND, s); };

export interface VideoMeta { width: number; height: number; seconds: number }
/** What engines tell about a video's sound (each its own way), once it played a moment. */
type Heard = HTMLVideoElement & { mozHasAudio?: boolean; webkitAudioDecodedByteCount?: number; audioTracks?: { length: number } };
const hasSound = (v: Heard): boolean | undefined =>
  v.audioTracks ? v.audioTracks.length > 0 : v.mozHasAudio ?? (v.webkitAudioDecodedByteCount === undefined ? undefined : v.webkitAudioDecodedByteCount > 0 || (v.currentTime > 0.6 && !v.seeking ? false : undefined));

export function VideoPlayer(props: {
  name: string;
  /** Where it plays from; none yet: play asks for it. */
  src?: string;
  /** Its length in seconds, when it is known before the video is here. */
  seconds?: number;
  /** It has no sound, or none this device can play. */
  silent?: boolean;
  /** How much of it is here (0 to 1) while it can't play yet. */
  part?: number;
  /** Somebody pressed play: it starts as soon as it can. */
  wanted: boolean;
  want: (on: boolean) => void;
  /** It plays or fills the screen: keep it. */
  busy: (on: boolean) => void;
  bad: () => void;
  meta: (m: VideoMeta) => void;
  save: JSX.Element;
}) {
  let box!: HTMLDivElement;
  let video!: HTMLVideoElement;
  const [begun, setBegun] = createSignal(false);
  const [on_, setOn] = createSignal(false);
  const [at, setAt] = createSignal(0);
  const [length, setLength] = createSignal(NaN);
  const [loaded, setLoaded] = createSignal(0);
  const [rate, setRate] = createSignal(1);
  const [quiet, setQuiet] = createSignal(false);
  const [stalled, setStalled] = createSignal(false);
  const [awake, setAwake] = createSignal(true);
  const [full, setFull] = createSignal<false | "screen" | "window">(false);
  const [jumped, setJumped] = createSignal(0);
  const [shape, setShape] = createSignal({ w: 16, h: 9 });
  const wide = () => shape().w >= shape().h;
  const seconds = () => (Number.isFinite(length()) ? length() : props.seconds ?? NaN);
  const silent = () => props.silent || quiet();
  const touch = touchUi();

  // ── the file ──
  let tries = 0;
  let measured = false;
  createEffect(on(() => props.src, (src) => {
    if (!src) return;
    tries = 0;
    measured = false;
    // The fragment makes phones draw the first picture before it plays.
    video.src = at() ? src : `${src}#t=0.001`;
    onCleanup(() => {
      release(video);
      setBegun(false);
      setOn(false);
      setLoaded(0);
      setStalled(false);
    });
  }));
  /** It plays: the button that was pressed goes, and the keyboard stays with the player. */
  const begin = () => {
    const at = document.activeElement;
    const keep = !begun() && (!at || at === document.body || box.contains(at));
    setBegun(true);
    if (keep) box.focus({ preventScroll: true });
  };
  const play = () => {
    if (!props.src) return props.want(true);
    // Not allowed without a tap (or taken away meanwhile): the play button is still there.
    void video.play().catch(() => {});
  };
  createEffect(on(() => props.wanted && props.src, (go) => go && play()));
  const failed = () => {
    if (!video.getAttribute("src")) return;
    // A device out of decoders for a moment, a connection that broke off: once more before giving up.
    if (tries++) return props.bad();
    setTimeout(() => {
      const src = video.getAttribute("src");
      if (!src) return;
      video.src = src;
      if (props.wanted || begun()) play();
    }, 400);
  };
  const seek = seeker(() => video);
  const go = (t: number) => {
    const to = clamp(t, 0, Number.isFinite(seconds()) ? seconds() : t);
    setAt(to);
    seek.to(to);
    wake();
  };
  const read = () => {
    // Some don't say how long they are until read to their end (recorded in a browser).
    if (video.duration === Infinity && !measured && video.src.startsWith("blob:")) {
      measured = true;
      video.addEventListener("durationchange", () => { video.currentTime = at(); }, { once: true });
      video.currentTime = 1e7;
    } else setLength(video.duration);
    if (video.videoWidth) setShape({ w: video.videoWidth, h: video.videoHeight });
    props.meta({ width: video.videoWidth, height: video.videoHeight, seconds: video.duration });
    if (at()) video.currentTime = at();
    video.playbackRate = rate();
  };
  const tick = () => {
    if (!begun()) return;
    if (!holding && !video.seeking && !seek.waits()) setAt(video.currentTime);
    const b = video.buffered;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= video.currentTime + 0.1 && b.end(i) >= video.currentTime) setLoaded(b.end(i) / video.duration || 0);
    if (hasSound(video) === false) setQuiet(true);
  };
  createEffect(() => { video.volume = sound().volume; video.muted = sound().muted; });
  createEffect(() => props.busy(on_() || !!full()));

  // ── controls that come and go ──
  let sleep: ReturnType<typeof setTimeout> | undefined;
  let holding = false;
  const wake = (ms = HIDE_MS) => {
    setAwake(true);
    clearTimeout(sleep);
    sleep = setTimeout(() => {
      if (on_() && !holding && !box.querySelector(":is(.vp-bar, .lb-bar) :focus-visible")) setAwake(false);
    }, ms);
  };
  const shown = () => begun() && (awake() || !on_());
  const toggle = () => (on_() ? video.pause() : play());
  let resume = false;
  const hold = (now: boolean) => {
    holding = now;
    if (now) {
      resume = on_();
      video.pause();
    } else if (resume) play();
    wake();
  };
  onCleanup(() => { clearTimeout(sleep); clearTimeout(tapped); clearTimeout(shownJump); });

  // ── mouse and finger on the picture ──
  let pointer = "mouse";
  /** Whether the controls were there as the finger came down: a tap moves the focus here too, which shows them before its click. */
  let there: boolean | undefined;
  let last = { side: 0, t: 0 };
  let tapped: ReturnType<typeof setTimeout> | undefined;
  let shownJump: ReturnType<typeof setTimeout> | undefined;
  const jump = (by: number) => {
    setJumped((n) => (Math.sign(n) === Math.sign(by) ? n + by : by));
    clearTimeout(shownJump);
    shownJump = setTimeout(() => setJumped(0), 650);
    go(video.currentTime + by);
  };
  const face = (e: MouseEvent) => {
    const seen = there ?? shown();
    there = undefined;
    if (!begun()) return play();
    if (pointer !== "touch") {
      box.focus({ preventScroll: true });
      return toggle();
    }
    const r = box.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, side = x < 0.4 ? -1 : x > 0.6 ? 1 : 0;
    const again = side && side === last.side && e.timeStamp - last.t < DOUBLE_MS;
    last = { side, t: e.timeStamp };
    clearTimeout(tapped);
    if (again) return jump(side * JUMP);
    // At the sides a second tap may follow: hiding waits for it, showing doesn't.
    if (!seen) return wake();
    tapped = setTimeout(() => on_() && setAwake(false), side ? DOUBLE_MS : 0);
  };
  /** A pressed control leaves the keyboard with the player: down is quieter, not 5 seconds back. */
  const stay = (e: MouseEvent) => {
    if ((e.target as Element).closest("input")) return;
    e.preventDefault();
    box.focus({ preventScroll: true });
  };
  const keys = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Hidden controls would be passed over.
    if (e.key === "Tab") return void (begun() && wake());
    const button = (e.target as Element).closest("button, input"), k = e.key.toLowerCase();
    if (button && (k === " " || k === "enter" || (button.matches("input") && k.startsWith("arrow")))) return;
    const step = (v: number) => setSound({ volume: clamp(Math.round((sound().volume + v) * 20) / 20, 0, 1), muted: false });
    const act = { " ": toggle, k: toggle, arrowleft: () => go(at() - 5), arrowright: () => go(at() + 5), arrowup: () => step(0.1), arrowdown: () => step(-0.1),
      m: () => setSound({ ...sound(), muted: !sound().muted }), f: () => void flip(), escape: full() ? () => void leave() : undefined }[k];
    if (!act || (!begun() && !/^[ k]$|escape/.test(k))) return;
    e.preventDefault();
    e.stopPropagation();
    act();
    wake();
  };

  // ── full screen ──
  const windows = isDesktopApp && /Windows/.test(navigator.userAgent);
  const fill = (value: boolean) => native("plugin:window|set_fullscreen", { value }).catch(() => {});
  /** The window filled the screen before the video did. */
  let was: Promise<unknown> = Promise.resolve(false);
  let releaseBack = () => {};
  const chat = useContext(VisualPlacement);
  /** Where the video was in the chat, and in what window. */
  let place: { page: HTMLElement; top: number; window: string } | undefined;
  let stopReturning = () => {};
  const windowNow = () => `${innerWidth}x${innerHeight}`;
  /** The screen it fills, and there the picture's place and its buttons'. */
  const [around, setAround] = createSignal<ReturnType<typeof screenOf>>();
  const room = createMemo(() => (full() && around() ? roomFor(shape().w, shape().h, around()!, Infinity, true) : undefined));
  const entered = (how: "screen" | "window") => {
    if (full()) return;
    setFull(how);
    setAround(screenOf(box));
    box.focus({ preventScroll: true });
    // WebView2 only fills its own window with it.
    if (windows) was = native<boolean>("plugin:window|is_fullscreen").catch(() => false).then((w) => { if (!w) void fill(true); return w; });
    // A phone's browser can be asked to turn.
    if (touch && how === "screen" && wide()) void (screen.orientation as { lock?: (o: string) => Promise<void> })?.lock?.("landscape").catch(() => {});
    wake();
  };
  /**
   * The chat was laid out for another screen meanwhile: back to where the video was in it. On a phone that is held the
   * other way by now that can be a place nobody sees. Then it comes to the middle of the view, and is read from there.
   */
  const comeBack = ({ page, top, window: before }: NonNullable<typeof place>) => {
    const settle = () => requestAnimationFrame(() => requestAnimationFrame(() => {
      if (full() || !box.isConnected) return;
      const by = box.getBoundingClientRect().top - top;
      if (windowNow() !== before) chat?.show(box);
      else if (Math.abs(by) > 1) { page.scrollTop += by; chat?.resized(box); }
    }));
    settle();
    // A phone turns back a moment later. Whoever scrolls by then has their own place.
    stopReturning();
    const late = setTimeout(() => stopReturning(), 2000);
    stopReturning = () => { clearTimeout(late); removeEventListener("resize", settle); page.removeEventListener("pointerdown", stopReturning); page.removeEventListener("wheel", stopReturning); };
    addEventListener("resize", settle);
    page.addEventListener("pointerdown", stopReturning);
    page.addEventListener("wheel", stopReturning, { passive: true });
  };
  const left = () => {
    if (!full()) return;
    setFull(false);
    box.removeAttribute("data-turn");
    releaseBack();
    if (windows) void was.then((w) => w || fill(false));
    try { screen.orientation?.unlock?.(); } catch { /* It wasn't turned. */ }
    if (place) comeBack(place);
    wake();
  };
  const enter = async () => {
    const page = box.closest<HTMLElement>(".transcript");
    stopReturning();
    place = page ? { page, top: box.getBoundingClientRect().top, window: windowNow() } : undefined;
    // The Android app turns a phone for it (vendor/wry, RustWebChromeClient.kt).
    box.toggleAttribute("data-turn", wide());
    // Back leaves full screen, not the chat. Its step needs the tap that filling the screen uses up: it goes first.
    releaseBack = useBackToClose(() => void leave());
    await Promise.resolve();
    try {
      if (!document.fullscreenEnabled) throw new Error("not here");
      await box.requestFullscreen({ navigationUI: "hide" });
      entered("screen");
    } catch {
      // The top layer: nothing around the box can cut it off or lie over it.
      box.setAttribute("popover", "manual");
      box.showPopover?.();
      entered("window");
    }
  };
  const leave = async () => {
    if (document.fullscreenElement === box) await document.exitFullscreen().catch(() => {});
    if (box.hasAttribute("popover")) {
      box.hidePopover?.();
      box.removeAttribute("popover");
    }
    left();
  };
  const flip = () => (full() ? leave() : enter());
  onMount(() => {
    const changed = () => full() === "screen" && document.fullscreenElement !== box && left();
    document.addEventListener("fullscreenchange", changed);
    const size = new ResizeObserver(() => full() && setAround(screenOf(box)));
    size.observe(box);
    // Nobody sees it any more, for longer than the chat takes to find its place again: it waits.
    let away: ReturnType<typeof setTimeout> | undefined;
    const seen = new IntersectionObserver((all) => {
      clearTimeout(away);
      if (!all.at(-1)!.isIntersecting) away = setTimeout(() => !full() && video.pause(), 500);
    });
    seen.observe(box);
    onCleanup(() => {
      document.removeEventListener("fullscreenchange", changed);
      size.disconnect();
      seen.disconnect();
      clearTimeout(away);
      stopReturning();
      if (full()) void leave();
      releaseBack();
    });
  });

  /** Neither the chat's swipes and long press nor its menu: this finger is on a control, or the video fills the screen. */
  const mine = (e: Event) => e.stopPropagation();
  return (
    <div ref={box} class="vp" classList={{ full: !!full(), begun: begun(), shown: shown(), asleep: begun() && !shown(), touch, wide: wide() }} tabindex="0" role="group" aria-label={`Video: ${props.name}`}
      data-full={full() || undefined} data-buttons={room()?.at} style={room() && { "--pic-w": `${room()!.w}px`, "--pic-h": `${room()!.h}px` }} data-noswipe={full() ? "" : undefined}
      onPointerDown={(e) => { pointer = e.pointerType; there = shown(); if (full()) mine(e); }} onPointerMove={(e) => { if (full()) mine(e); if (e.pointerType === "mouse") wake(); }}
      onPointerLeave={(e) => e.pointerType === "mouse" && wake(700)} onContextMenu={(e) => { if (full()) { e.preventDefault(); mine(e); } }}
      onClick={face} onFocusIn={() => begun() && wake()} onDblClick={(e) => pointer !== "touch" && !(e.target as Element).closest("button, .vp-bar, .lb-bar") && begun() && void flip()} on:keydown={keys}>
      <video ref={video} playsinline preload="metadata" disablepictureinpicture tabindex="-1" aria-label={props.name}
        onLoadedMetadata={read} onDurationChange={() => { if (Number.isFinite(video.duration)) { setLength(video.duration); props.meta({ width: video.videoWidth, height: video.videoHeight, seconds: video.duration }); } }} onTimeUpdate={tick} onProgress={tick} onSeeked={() => { seek.landed(); tick(); }}
        onPlay={() => { alone(video); begin(); setOn(true); wake(); }} onPause={() => { if (!holding) setOn(false); }}
        onEnded={() => { setOn(false); setAt(seconds()); }} onWaiting={() => setStalled(true)} onPlaying={() => setStalled(false)} onCanPlay={() => setStalled(false)} onError={failed} />
      <Show when={!begun()}>
        <Show when={Number.isFinite(seconds())}><span class="vp-length">{clock(seconds())}</span></Show>
        <button type="button" class="vp-big" aria-label={props.wanted && !props.src ? `Don't load ${props.name}` : `Play ${props.name}`}
          onClick={(e) => { mine(e); if (props.wanted && !props.src) props.want(false); else play(); }}>
          <Show when={props.wanted && !props.src} fallback={<Sign name="play" size={30} />}><Ring part={props.part ?? 0} size={34} /></Show>
        </button>
      </Show>
      <Show when={begun()}>
        <Show when={stalled() && on_()} fallback={<Show when={touch}>
          <button type="button" class="vp-big vp-fades" tabindex={shown() ? 0 : -1} aria-label={on_() ? "Pause" : "Play"} onPointerDown={mine} onClick={(e) => { mine(e); toggle(); wake(); }}><Sign name={on_() ? "pause" : "play"} size={30} /></button>
        </Show>}><span class="vp-wait"><Tessellate size={9} label="Loading" /></span></Show>
        <Show when={jumped()}><span class="vp-jump" classList={{ back: jumped() < 0 }}>{jumped() < 0 ? "−" : "+"}{Math.abs(jumped())} s</span></Show>
        <div class="vp-bar vp-fades" data-noswipe onPointerDown={mine} onMouseDown={stay} onClick={mine}>
          <Show when={!touch}><button type="button" class="vp-btn" aria-label={on_() ? "Pause" : "Play"} onClick={() => { toggle(); wake(); }}><Sign name={on_() ? "pause" : "play"} /></button></Show>
          <span class="vp-time"><b>{clock(at())}</b><span> / {clock(seconds())}</span></span>
          <Scrub at={at()} length={seconds()} loaded={loaded()} onSeek={go} onHold={hold} />
          <Show when={silent()} fallback={<Show when={!touch}>
            <span class="vp-sound">
              <button type="button" class="vp-btn" aria-label={sound().muted ? "Sound on" : "Sound off"} aria-pressed={sound().muted} onClick={() => setSound({ volume: sound().volume || 1, muted: !sound().muted && sound().volume > 0 })}><Sign name={sound().muted || !sound().volume ? "silent" : "sound"} /></button>
              <input type="range" min="0" max="1" step="0.05" aria-label="Volume" value={sound().muted ? 0 : sound().volume} onInput={(e) => setSound({ volume: Number(e.currentTarget.value), muted: false })} />
            </span>
          </Show>}><span class="vp-btn vp-none" role="img" aria-label="No sound"><Sign name="silent" /></span></Show>
          <button type="button" class="vp-btn vp-speed" aria-label={`Speed ${rate()}×`} onClick={() => { setRate(faster(rate())); video.playbackRate = rate(); wake(); }}>{rate()}×</button>
          <Show when={!full()}><button type="button" class="vp-btn" aria-label="Full screen" onClick={() => void flip()}><Icon name="maximize" size={20} /></button></Show>
        </div>
      </Show>
      <Show when={full()}>
        <div class="lb-bar" classList={{ "vp-fades": begun() }} onPointerDown={mine} onMouseDown={stay} onClick={mine}>
          <span class="grow" />
          {props.save}
          <button type="button" class="lb-btn lb-close" aria-label="Close" onClick={() => void leave()}><Icon name="x" size={20} /></button>
        </div>
      </Show>
      <Show when={!props.src && props.part !== undefined}><i class="vp-part" style={{ transform: `scaleX(${props.part})` }} /></Show>
    </div>
  );
}
