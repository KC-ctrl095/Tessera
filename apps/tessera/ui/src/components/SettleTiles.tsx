/**
 * A small set of tesserae arrives together for
 * pairing and setup. The centre stone is gold.
 */
export function SettleTiles(props: { size?: number; class?: string; count?: 4 | 9 }) {
  const n = () => props.count ?? 9;
  return (
    <span class={"settle-tiles" + (props.class ? " " + props.class : "")} style={{ "--st": `${props.size ?? 9}px`, "grid-template-columns": `repeat(${n() === 4 ? 2 : 3}, var(--st))` }} aria-hidden="true">
      {Array.from({ length: n() }, (_, i) => (
        <i class={(n() === 9 && i === 4) || (n() === 4 && i === 1) ? "g" : i === 6 ? "l" : ""} />
      ))}
    </span>
  );
}
