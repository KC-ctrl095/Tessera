// Name this device during pairing and report what it is when it connects.
import type { DeviceClient } from "../proto/DeviceClient";
import type { DeviceInfo } from "../proto/DeviceInfo";
import { appUpdateState, isDesktopApp, native } from "./native";
import { call } from "./store";
import { isTauriMobile } from "./util";

/** Samsung's model numbers (SM-F946B…) in the names people know. */
const SAMSUNG: [RegExp, string][] = [
  [/^SM-F9/i, "Galaxy Z Fold"],
  [/^SM-F7/i, "Galaxy Z Flip"],
  [/^SM-[SG]9/i, "Galaxy S"],
  [/^SM-N9/i, "Galaxy Note"],
  [/^SM-A/i, "Galaxy A"],
  [/^SM-M/i, "Galaxy M"],
  [/^SM-[XTP]/i, "Galaxy Tab"],
];

/** A phone's maker and model ("samsung", "SM-F946B") as people say it ("Galaxy Z Fold"). */
export function friendlyModel(maker: string | null | undefined, model: string | null | undefined): string | null {
  const m = (model ?? "").trim();
  const mk = (maker ?? "").trim();
  if (!m || /^k$/i.test(m)) return null;
  for (const [re, name] of SAMSUNG) if (re.test(m)) return name;
  if (/^SM-/i.test(m)) return "Galaxy";
  if (!mk || m.toLowerCase().startsWith(mk.toLowerCase()) || /^(pixel|galaxy|iphone|ipad)/i.test(m)) return m;
  return `${mk.charAt(0).toUpperCase()}${mk.slice(1)} ${m}`;
}

/** The model an Android browser or app shows in its user agent ("SM-F946B"), if any. */
export function uaModel(ua = navigator.userAgent): string | null {
  const m = /Android [\d.]+; ([^;)]+?)(?: Build\/[^;)]*)?[;)]/.exec(ua);
  const model = m?.[1]?.trim();
  return model && !/^(k|wv|mobile)$/i.test(model) ? model : null;
}


/** What the shell says about this device (`device_report`; the desktop and phone apps). */
interface DeviceReport {
  computer: string | null;
  host: string | null;
  manufacturer: string | null;
  model: string | null;
}
let report: Promise<DeviceReport | null> | null = null;
export const deviceReport = () => (report ??= native<DeviceReport>("device_report").catch(() => null));


/** Tell the server what this device is (once per connection; it never renames anything). This device as the server has it. */
export async function sayHello(): Promise<DeviceInfo | null> {
  const [r, app] = await Promise.all([deviceReport(), appUpdateState().catch(() => null)]);
  const client: DeviceClient = isTauriMobile ? "phone" : isDesktopApp ? "app" : "browser";
  const model = isTauriMobile || /Android/i.test(navigator.userAgent) ? (friendlyModel(r?.manufacturer, r?.model) ?? friendlyModel(null, uaModel())) : null;
  return call<DeviceInfo>({
    method: "device_hello",
    params: { client, ...(r?.computer ? { computer: r.computer } : {}), ...(r?.host ? { host: r.host } : {}), ...(model ? { model } : {}), version: app?.version ?? __APP_VERSION__, ...(app ? { platform: app.platform } : {}) },
  }).catch(() => null); // an older server doesn't know it
}
