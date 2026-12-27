export type Link = { from: string; to: string };

/** IDs and links are validated by the caller. Spans retain input order and direction. */
export function diagramLayout(ids: string[], links: Link[]) {
  const index = new Map(ids.map((id, i) => [id, i]));
  const outgoing = ids.map(() => [] as number[]);
  for (const { from, to } of links) outgoing[index.get(from)!].push(index.get(to)!);

  // In reverse DFS finish order only back edges point upstream. Flip those
  // for the longest-path pass, without changing the actual connections.
  const visited = new Set<number>();
  const order: number[] = [];
  function visit(i: number) {
    if (visited.has(i)) return;
    visited.add(i);
    outgoing[i].forEach(visit);
    order.push(i);
  }
  ids.forEach((_, i) => visit(i));
  order.reverse();
  const parents = ids.map(() => [] as number[]);
  outgoing.forEach((targets, i) => {
    for (const j of targets) {
      if (order.indexOf(i) < order.indexOf(j)) parents[j].push(i);
      else parents[i].push(j);
    }
  });
  const depth = ids.map(() => 0);
  for (const i of order) {
    for (const p of parents[i]) depth[i] = Math.max(depth[i], depth[p] + 1);
  }

  // Sort by mean parent position, normalized so a long edge from a
  // differently sized rank still contributes in the same coordinates.
  const rows = Array.from({ length: Math.max(...depth) + 1 }, () => [] as number[]);
  depth.forEach((d, i) => rows[d].push(i));
  const position: number[] = [];
  const mean = (i: number) => parents[i].reduce((s, p) => s + position[p], 0) / (parents[i].length || 1);
  for (const row of rows) {
    row.sort((a, b) => mean(a) - mean(b) || a - b);
    row.forEach((i, j) => position[i] = (j + .5) / row.length);
  }
  return {
    ranks: rows.map(row => row.map(i => ids[i])),
    spans: links.map(({ from, to }) => ({ from: depth[index.get(from)!], to: depth[index.get(to)!] })),
  };
}
