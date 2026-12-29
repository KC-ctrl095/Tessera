import { motionPreference, reducedMotion } from "./util";

let ink: CSSStyleDeclaration | undefined;
const tokens = new Map<string, string>();
function token(name: string) {
  if (!tokens.has(name)) {
    ink ??= getComputedStyle(document.documentElement);
    tokens.set(name, ink.getPropertyValue(name).trim());
  }
  return tokens.get(name)!;
}

type Speed = "--t-fast" | "--t" | "--t-slow";
type Curve = "--ease" | "--ease-out" | "--spring";
/** (The build shortens "160ms" to ".16s".) */
export const motionMs = (speed: Speed) => parseFloat(token(speed)) * (token(speed).endsWith("ms") ? 1 : 1000);

export function move(el: Element | null | undefined, frames: Keyframe[], speed: Speed, curve: Curve = "--ease-out", fill?: FillMode) {
  if (reducedMotion()) return;
  const a = el?.animate?.(frames, {
    duration: motionMs(speed), easing: token(curve), fill,
  });
  // One that holds its last picture is cancelled by who started it, once its element is gone.
  if (!fill) void a?.finished?.then(letGo, () => {});
  return a;
}

/**
 * A motion that is over lets go of the element it moved. WebKit (up to 2.54.5) keeps a finished animation until it is
 * cancelled, and with it the element and everything around it, also after it left the page: the whole chat of every tile that ever slid in.
 */
export const letGo = (a: Animation) => a.cancel();

export const scrollBehavior = (): ScrollBehavior => reducedMotion() ? "auto" : "smooth";

/** Wait for this element's own named motion, or clean up if the browser drops it. */
export function afterMotion(el: Element, type: "animation" | "transition", name: string, speed: Speed, done: () => void) {
  if (reducedMotion()) {
    done();
    return () => {};
  }
  const end = `${type}end`;
  const media = motionPreference();
  const event = (e: Event) => {
    if (e.target !== el) return;
    const key = type === "animation" ? (e as AnimationEvent).animationName : (e as TransitionEvent).propertyName;
    if (key === name) finish();
  };
  const change = () => { if (reducedMotion()) finish(); };
  const stop = () => {
    clearTimeout(timer);
    el.removeEventListener(end, event);
    media?.removeEventListener("change", change);
  };
  const finish = () => { stop(); done(); };
  const timer = setTimeout(finish, motionMs(speed) + 64);
  el.addEventListener(end, event);
  media?.addEventListener("change", change);
  return stop;
}
