// Something that was pressed twice: the first press took a sheet, a dialog or a menu away, and what lies under that
// spot isn't pressed by the second one, nor by the rest of the same press.
import { wentAt } from "../components/primitives";

let press: { x: number; y: number; on: Node; at: number } | undefined;
let second = false;
for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "contextmenu"])
  addEventListener(type, (e) => {
    const { clientX: x, clientY: y, target } = e as MouseEvent;
    const again = !!press && wentAt > press.at && performance.now() - wentAt < 500 && !press.on.isConnected && Math.hypot(x - press.x, y - press.y) < 32;
    if (type === "pointerdown") {
      second = again;
      if (!again) press = { x, y, on: target as Node, at: performance.now() };
    }
    // (A key or the app itself pressing a button is no second press.)
    if (type === "click" && !(e as MouseEvent).detail) {
      press = undefined;
      return;
    }
    if (!again && !second) return;
    if (type === "click") second = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
// (What went away by a key wasn't pressed away.)
addEventListener("keydown", () => { press = undefined; }, true);
