// A picture, a video or a recording an agent shared, seen and heard right in the
// chat, in a frame of its own shape that is there before its bytes. Those come only
// near the visible part of the chat, once for watching and saving (lib/mediaStore.ts);
// the apps play a video while it still arrives. Under it: name, facts, Save
// (MediaLine.tsx). What this device can't show falls back to the file's card.
import { Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import { openPlaces, sharedViewFile } from "../../lib/fileOpen";
import type { SharedFile } from "../../lib/files";
import { lsGet, lsSet, isTauri } from "../../lib/util";
import { clock, factsLine, partOf } from "../../lib/mediaFacts";
import { DEFAULT_SIZE, mediaShape, mediaSize, waitsForTap, type MediaKind } from "../../lib/mediaFrame";
import { hold, take, wholeOf, type Progress, type Take } from "../../lib/mediaStore";
import { isDesktopApp, native } from "../../lib/native";
import { metered } from "../../lib/networkCost";
import { onDemand } from "../../lib/onDemand";
import { openViewer } from "../../lib/viewer";
import { fromMiddle, unread, watchNear } from "../../lib/visualFrame";
import { openFileMenu } from "../files/fileMenu";
import { Icon, Tessellate } from "../icons";
import { longPress, type Anchor } from "../primitives";
import { Ring, Scrub, Sign, alone, faster, release, seeker } from "./MediaControls";
import { MediaLine, SaveButton } from "./MediaLine";
import "../../styles/shared-media.css";

const playerPart = onDemand(() => import("./VideoPlayer"));

/** The most the chat holds of one file (the same as the picture viewer). */
const MOST = 256 << 20;
const KEEP_MS = 8000;
/** Fetching that is over sooner than this isn't worth numbers. */
const SOON_MS = 400;

/** A type the player knows: some servers call every file octet-stream. */
function mimeOf(f: SharedFile, kind: MediaKind) {
  const ext = /\.([a-z0-9]+)$/i.exec(f.name)?.[1]?.toLowerCase() ?? "";
  if (/^(image|video|audio)\//.test(f.mime)) return f.mime === "video/quicktime" ? "video/mp4" : f.mime;
  if (kind === "picture") return `image/${ext === "svg" ? "svg+xml" : ext === "jpg" ? "jpeg" : ext}`;
  return `${kind}/${ext === "mov" || ext === "m4v" ? "mp4" : ext === "mp3" ? "mpeg" : ext}`;
}

// Facts learned from the files themselves, for servers that don't say them: width, height, seconds.
type Learned = [w: number, h: number, seconds?: number];
const SIZES = "tessera.mediaSizes";
const known = (id: string): Learned | undefined => lsGet<Record<string, Learned>>(SIZES, {})[id];
function learn(id: string, facts: Learned) {
  const all = Object.entries(lsGet<Record<string, Learned>>(SIZES, {})).filter(([k]) => k !== id).slice(-199);
  lsSet(SIZES, Object.fromEntries([...all, [id, facts]]));
}

/** What the apps' own server on this device says about playing it from there (src-tauri/src/media.rs).
 *  `whole`: it plays, so the rest comes too, ahead of the player and ready to be saved, until `rest`. */
const address = (f: SharedFile, kind: MediaKind, whole?: boolean) => native<string>("media_open", { id: f.id, mime: mimeOf(f, kind), size: f.size, whole, deep: !!f.deep_color }).catch(() => null);
const rest = (f: SharedFile) => void native("media_rest", { id: f.id }).catch(() => {});

const linuxApp = isDesktopApp && /Linux/.test(navigator.userAgent);
/** The Linux app's web engine can end with the whole page on such colours (NVIDIA's driver): only the app knows. */
const risky = (f: SharedFile) => !!f.deep_color && linuxApp;

/** Sound this device has no decoder for (a Linux computer without the AAC package). */
const CODECS: Record<string, string> = { aac: 'audio/mp4; codecs="mp4a.40.2"', opus: 'audio/webm; codecs="opus"', mp3: "audio/mpeg" };
let probe: HTMLVideoElement | undefined;
const hears = (codec: string) => !CODECS[codec] || (probe ??= document.createElement("video")).canPlayType(CODECS[codec]) !== "";

export function SharedMedia(props: { file: SharedFile; kind: MediaKind; private?: boolean; fallback: (note: string) => JSX.Element }) {
  let box!: HTMLDivElement;
  const f = () => props.file;
  const [near, setNear] = createSignal(false);
  /** Pressed: it may be fetched, whatever its size; and it starts once it can, that one time. */
  const [asked, setAsked] = createSignal(false);
  const [go, setGo] = createSignal(false);
  const [url, setUrl] = createSignal<string>();
  const [bad, setBad] = createSignal(risky(props.file) && !!props.private);
  const [busy, setBusy] = createSignal(false);
  const [come, setCome] = createSignal<Progress>();
  /** The Linux app can be out of decoders for a while (a busy graphics card): it rests until play is pressed. */
  const [rests, setRests] = createSignal(false);
  // A private chat's file is never written to this device's disk to play it.
  const [streams, setStreams] = createSignal(isTauri && !props.private && props.kind !== "picture");
  const before = known(f().id);
  const [size, setSize] = createSignal<[number, number] | undefined>(mediaSize(f()) ?? (before?.[0] ? [before[0], before[1]] : undefined));
  const [facts, setFacts] = createSignal<Learned>([...(size() ?? [0, 0]), f().duration_ms ? f().duration_ms! / 1000 : before?.[2]] as Learned);
  if (props.kind === "video") void playerPart.load();
  // Streaming takes only its beginning until it plays: just a costly connection is spared that.
  const waits = () => !asked() && !busy() && (rests() || !wholeOf(f().id) && (streams() ? metered() && waitsForTap(f().size, true) : waitsForTap(f().size, metered())));
  onMount(() => {
    let off: ReturnType<typeof setTimeout> | undefined;
    const stop = watchNear(box, (n) => {
      clearTimeout(off);
      if (n) setNear(true);
      else off = setTimeout(() => setNear(false), KEEP_MS);
    });
    onCleanup(() => {
      clearTimeout(off);
      stop();
    });
  });
  // Far away its bytes go again, unless it is being watched or listened to: only a changed answer
  // counts, not what it is made of (the reader scrolls on, the phone leaves the Wi-Fi).
  const wanted = createMemo(() => (near() || busy()) && !waits() && !bad());
  createEffect(on([wanted, streams], ([want, stream]) => {
    if (!want) return;
    let gone = false, made: string | undefined, got: Take | undefined, letGo: (() => void) | undefined, late: ReturnType<typeof setTimeout> | undefined, latest: Progress | undefined;
    if (stream) void address(f(), props.kind).then((a) => {
      if (gone) return;
      // An app from before this, or a device that can't: the page's own store.
      if (a) setUrl(a);
      else failed();
    });
    else {
      late = setTimeout(() => { late = undefined; setCome(latest); }, SOON_MS);
      got = take(f(), { rank: asked() ? 2 : 1, max: MOST, off: () => fromMiddle(box), progress: (p) => { latest = p; if (!late) setCome(p); } });
      urge = got.urge;
      got.blob.then((b) => {
        if (gone) return;
        if (!b) return void setBad(true);
        letGo = hold(f().id);
        setUrl((made = URL.createObjectURL(new Blob([b], { type: mimeOf(f(), props.kind) }))));
      }, () => gone || setBad(true)).finally(() => { clearTimeout(late); setCome(undefined); });
    }
    onCleanup(() => {
      gone = true;
      clearTimeout(late);
      urge = undefined;
      got?.stop();
      if (stream) rest(f());
      setUrl(undefined);
      setCome(undefined);
      if (made) URL.revokeObjectURL(made);
      letGo?.();
    });
  }));
  let urge: (() => void) | undefined;
  const want = (now: boolean) => { setAsked(now); setGo(now); if (now) urge?.(); };
  const working = (now: boolean) => {
    if (now) setGo(false);
    if (now && !busy() && streams()) void address(f(), props.kind, true);
    // Paused, it goes on arriving, but not on a connection that costs money.
    if (!now && busy() && streams() && metered()) rest(f());
    setBusy(now);
  };
  const failed = () => {
    if (linuxApp && url() && !asked() && !busy()) setRests(true);
    else if (streams() && !risky(f())) setStreams(false);
    else setBad(true);
  };

  const [seen, setSeen] = createSignal(false);
  /** Its own size, once seen: the frame takes it when it was asked for, or where nobody is reading. */
  const learned = (w: number, h: number, seconds?: number) => {
    if (w) setSeen(true);
    const now: Learned = [w || facts()[0], h || facts()[1], seconds && Number.isFinite(seconds) ? seconds : facts()[2]];
    // Of a private chat nothing is written down.
    if (!props.private && now.some((v, i) => v !== facts()[i])) learn(f().id, now);
    setFacts(now);
    if (!w || !h || size()) return;
    const r = box.getBoundingClientRect(), view = box.closest(".transcript")?.getBoundingClientRect();
    if (asked() || unread(box) || (view && (r.bottom <= view.top || r.top >= view.bottom))) setSize([w, h]);
  };

  const viewFile = () => ({ ...sharedViewFile(f()), ...(props.private ? { private: true } : {}) });
  // A tap views it and Save is beside it: the menu is there when there is more than that.
  const more = Object.values(openPlaces(viewFile())).some(Boolean);
  const menu = (anchor: Anchor) => { if (more) openFileMenu(anchor, viewFile(), null); };
  const press = longPress((x, y) => menu({ x, y }));
  const mute = () => props.kind === "video" && !!f().sound && f().sound !== "none" && !hears(f().sound!);
  const line = () => {
    const p = come();
    if (p) return p.waiting ? `Offline · ${partOf(p.have, p.size)}` : partOf(p.have, p.size);
    const [width, height, seconds] = facts();
    return [factsLine({ width, height, seconds, size: f().size }), mute() ? "No sound on this computer" : ""].filter(Boolean).join(" · ");
  };
  const part = () => { const p = come(); return p && p.size ? p.have / p.size : undefined; };
  const shape = () => mediaShape(...(size() ?? DEFAULT_SIZE));
  /** The frame has the picture's own shape, so the picture just fills it (shared-media.css). */
  const fits = () => { const s = size(), [w, h] = facts(); return !!s && !!h && Math.abs((s[0] / s[1]) / (w / h) - 1) < 0.02; };
  return (
    <Show when={!bad()} fallback={props.fallback(props.kind === "picture" ? "Can't show it here" : "Can't play here")}>
      <div ref={box} class="shared-media" data-file={f().id} data-media={props.kind} {...press} onContextMenu={(e) => { if (!more) return; e.preventDefault(); menu({ x: e.clientX, y: e.clientY }); }}
        style={props.kind === "audio" ? undefined : { "--media-w": shape().width }}>
        <Show when={props.kind !== "audio"} fallback={<Recording url={url()} name={f().name} seconds={facts()[2]} part={part()} wanted={go()} want={want} busy={working} bad={failed} learned={(s) => learned(0, 0, s)} />}>
          <div class="media-frame" classList={{ seen: seen(), fits: fits() }} style={shape()}>
            <Show when={props.kind === "picture"} fallback={
              <Show when={playerPart.get()}>{(m) => {
                const Player = m().VideoPlayer;
                return <Player name={f().name} src={url()} seconds={facts()[2]} silent={f().sound === "none" || mute()} part={part()} wanted={go()} want={want} busy={working} bad={failed}
                  meta={(v) => learned(v.width, v.height, v.seconds)} save={<SaveButton file={f()} />} />;
              }}</Show>
            }>
              <Show when={url()} fallback={<>
                {/* (The sign of a photo of one's own, ToldImage.tsx. Without a line the words under it say so.) */}
                <Show when={waits() || asked()} fallback={<Show when={wanted() && !come()?.waiting}><span class="vp-wait"><Tessellate size={9} label="Loading" /></span></Show>}>
                  <button type="button" class="vp-big" aria-label={`Show ${f().name}`} onClick={() => want(!asked())}><Show when={asked()} fallback={<Icon name="image" size={26} />}><Ring part={part() ?? 0} size={34} /></Show></button>
                </Show>
                <Show when={part() !== undefined}><i class="vp-part" style={{ transform: `scaleX(${part()})` }} /></Show>
              </>}>
                {(u) => <button type="button" class="shared-media-open" aria-label={`View ${f().name}`} onClick={() => !document.querySelector(".menu-pop") && openViewer([{ src: u(), alt: f().name, name: f().name }])}>
                  <img src={u()} alt={f().name} onLoad={(e) => learned(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)} onError={() => setBad(true)} />
                </button>}
              </Show>
            </Show>
          </div>
        </Show>
        <MediaLine file={f()} facts={line()} menu={more ? menu : undefined} />
      </div>
    </Show>
  );
}

/** A recording's line: play, where it is, how long it takes. */
function Recording(props: { url?: string; name: string; seconds?: number; part?: number; wanted: boolean; want: (on: boolean) => void; busy: (on: boolean) => void; bad: () => void; learned: (seconds: number) => void }) {
  let audio!: HTMLAudioElement;
  const [on_, setOn] = createSignal(false);
  const [at, setAt] = createSignal(0);
  const [length, setLength] = createSignal(NaN);
  const [rate, setRate] = createSignal(1);
  const seconds = () => (Number.isFinite(length()) ? length() : props.seconds ?? NaN);
  const run = (v: boolean) => { setOn(v); props.busy(v); };
  let tries = 0;
  createEffect(on(() => props.url, (u) => {
    if (!u) return;
    tries = 0;
    audio.src = u;
    onCleanup(() => { release(audio); run(false); });
  }));
  const play = () => { if (props.url) void audio.play().catch(() => {}); else props.want(true); };
  createEffect(on(() => props.wanted && props.url, (go) => go && play()));
  const failed = () => {
    const src = audio.getAttribute("src");
    if (!src) return;
    if (tries++) return props.bad();
    setTimeout(() => { if (audio.getAttribute("src") === src) { audio.src = src; if (props.wanted) play(); } }, 400);
  };
  // Some recordings don't say how long they are until read to their end.
  const tell = () => { setLength(audio.duration); props.learned(audio.duration); if (at()) audio.currentTime = at(); };
  const read = () => {
    if (audio.duration !== Infinity) return tell();
    audio.addEventListener("timeupdate", () => { audio.currentTime = 0; tell(); }, { once: true });
    audio.currentTime = 1e7;
  };
  const seek = seeker(() => audio);
  let holding = false;
  return (
    <div class="shared-audio">
      <button type="button" class="icon-btn shared-audio-play" aria-label={`${on_() ? "Pause" : "Play"} ${props.name}`} onClick={() => (props.wanted && !props.url ? props.want(false) : on_() ? audio.pause() : play())}>
        <Show when={props.wanted && !props.url} fallback={<Sign name={on_() ? "pause" : "play"} size={24} />}><Ring part={props.part ?? 0} size={24} /></Show>
      </button>
      <Scrub at={at()} length={seconds()} loaded={props.part ?? (props.url ? 1 : 0)} onSeek={(t) => { setAt(t); seek.to(t); }} onHold={(h) => (holding = h)} />
      <span class="shared-audio-time">{clock(at())} / {clock(seconds())}</span>
      <button type="button" class="icon-btn shared-audio-speed" aria-label={`Speed ${rate()}×`} onClick={() => { setRate(faster(rate())); audio.defaultPlaybackRate = audio.playbackRate = rate(); }}>{rate()}×</button>
      <audio ref={audio} preload="metadata" onLoadedMetadata={read} onSeeked={() => seek.landed()} onTimeUpdate={() => Number.isFinite(length()) && !holding && !audio.seeking && !seek.waits() && setAt(audio.currentTime)}
        onPlay={() => { alone(audio); run(true); }} onPause={() => run(false)} onEnded={() => { run(false); setAt(0); audio.currentTime = 0; }} onError={failed} />
    </div>
  );
}
