/** How far something moved after it had been there for `after` ms, from its places as [ms, px] frame by frame. In its
 *  first frame it can be measured before the page has followed it: that one is never painted. */
export function settled(places, after = 40) {
  const from = places[0]?.[0] + after, late = places.filter(([t]) => t >= from).map(([, px]) => px);
  return { frames: late.length, moved: late.length ? Math.round((Math.max(...late) - Math.min(...late)) * 10) / 10 : Infinity };
}
