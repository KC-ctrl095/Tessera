// Sound outputs while voice is on. Opening the microphone changes the device
// list by itself on desktops (the permission reveals devices, a headset
// switches profile), so a device change alone means nothing.

/** How long after voice starts a change is only the system settling. */
export const ROUTE_GRACE_MS = 3000;
/** A headset that switches profile leaves and comes back within this. */
export const ROUTE_SETTLE_MS = 1200;

/** Whether a sound output went away: the one case where a spoken reply could
 * move from headphones to a speaker. New devices, renamed ones and one that
 * was replaced by another (a headset changing profile) are not. */
export function outputLost(before: readonly { deviceId: string }[], after: readonly { deviceId: string }[]): boolean {
  const now = new Set(after.map((d) => d.deviceId));
  return after.length < before.length && before.some((d) => !now.has(d.deviceId));
}
