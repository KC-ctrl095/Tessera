// The sidebar's right edge: drag it, double-click for the normal width. Remembered on this device.
import "../styles/sidebar-edge.css";
import { prefs, setPrefs } from "../lib/prefs";

const MIN = 220;
const MAX = 560;
/** As wide as it is by itself, with this size of text (.sidebar in layout.css). */
const normal = () => Math.round(Math.max(260, Math.min(prefs.fontSize * 18.5, innerWidth * 0.4)));
const setWidth = (w: number) => {
  const next = Math.round(Math.min(MAX, innerWidth * 0.4, Math.max(MIN, w)));
  setPrefs("sidebarWidth", next === normal() ? undefined : next);
};

export function SidebarEdge() {
  const width = () => prefs.sidebarWidth ?? normal();
  const onDown = (e: PointerEvent & { currentTarget: HTMLElement }) => {
    if (e.button) return;
    e.preventDefault();
    const el = e.currentTarget, x = e.clientX, was = el.parentElement!.offsetWidth;
    const move = (m: PointerEvent) => setWidth(was + m.clientX - x);
    el.setPointerCapture(e.pointerId);
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", () => el.removeEventListener("pointermove", move), { once: true });
  };
  return (
    <div
      class="sb-edge"
      role="separator"
      aria-orientation="vertical"
      aria-label="Sidebar width"
      aria-valuenow={width()}
      aria-valuemin={MIN}
      aria-valuemax={MAX}
      tabIndex={0}
      onPointerDown={onDown}
      onDblClick={() => setPrefs("sidebarWidth", undefined)}
      onKeyDown={(e) => {
        const step = e.key === "ArrowRight" ? 10 : e.key === "ArrowLeft" ? -10 : 0;
        if (!step && e.key !== "Enter") return;
        e.preventDefault();
        setWidth(step ? width() + step : normal());
      }}
    />
  );
}
