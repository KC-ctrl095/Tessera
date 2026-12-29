// Whether this device's connection costs money per byte. One rule for every
// part that sends pictures (web view frames, a shown page's large picture):
// an explicit data saver, Android's metered flag when the app knows it, else
// a cellular link. Speed (including effectiveType) says nothing about cost.
import { createEffect, createRoot, createSignal, on } from "solid-js";

type Connection = { saveData?: boolean; type?: string; addEventListener?: EventTarget["addEventListener"] };
type CostSource = { onmessage: (event: MessageEvent) => void; postMessage(s: string): void };
const device = globalThis as { navigator?: { connection?: Connection }; tesseraNetworkCost?: CostSource };

// The chat imports this before a view needs it. Bind the current sources on
// first use, or right away on Android so its reply can precede the first picture.
let cost = device.tesseraNetworkCost && watch();

/** True on a metered connection (reactive). */
export const metered = () => (cost ??= watch())();

/** Called after the answer changes. Returns a function that stops it. */
export function onCostChange(cb: () => void): () => void {
  return createRoot(dispose => {
    createEffect(on(metered, cb, { defer: true }));
    return dispose;
  });
}

function watch() {
  const network = device.navigator?.connection;
  const android = device.tesseraNetworkCost;
  let systemMetered: boolean | undefined;
  const measure = () => network?.saveData === true || (systemMetered ?? network?.type === "cellular");
  const [costly, setCostly] = createSignal(measure());
  network?.addEventListener?.("change", () => setCostly(measure()));
  if (android) {
    android.onmessage = ({ data }) => {
      systemMetered = data === "true" ? true : data === "false" ? false : undefined;
      setCostly(measure());
    };
    try { android.postMessage("watch"); } catch { /* Only the browser hint is available. */ }
  }
  return costly;
}
