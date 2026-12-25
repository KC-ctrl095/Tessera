// Where the chat draws a visual the agent showed (components/board/InlineVisual.tsx
// draws it). Decided from the chat's records alone, never from which rows are on the
// page, so it holds while an answer streams, after a reload and in folded turns.
//
// * Within a turn it is drawn once: in the answer, where a `visual` block names it,
//   else at the last call that showed it.
// * Every later turn that shows it again draws it again.
// * A place keeps drawing it while that is still the version shown there. Once a later
//   place shows a newer one, it is a quiet line leading to the newest.

/** One mention of a visual: a `whiteboard` call that showed it, or a block in an answer. */
export interface Mention {
  /** The call's id, or `row#n` for the n-th block of a message's part. */
  key: string;
  board: string;
  /** Which turn, and which message in it (both only compared). */
  turn: number;
  message: number;
  /** The version a call showed (records of older servers don't say). Absent on blocks. */
  version?: number;
  block?: boolean;
}

/** `draw` it here, nothing (another place of this turn has it), or a line leading to `to`. */
export type Placed = "draw" | "none" | { to: string };

export const blockKey = (row: string, at: number) => `${row}#${at}`;

export function placeVisuals(mentions: readonly Mention[]): Map<string, Placed> {
  const out = new Map<string, Placed>();
  const boards = new Map<string, Mention[]>();
  for (const m of mentions) {
    const all = boards.get(m.board);
    if (all) all.push(m);
    else boards.set(m.board, [m]);
  }
  for (const all of boards.values()) {
    // The version seen at each place: a block shows what the last call before it made.
    let last: Mention | undefined;
    const seen = new Map<Mention, { version?: number; calls: number }>();
    let calls = 0;
    for (const m of all) {
      if (!m.block) {
        last = m;
        calls++;
      }
      seen.set(m, { version: last?.version, calls });
    }
    const turns: Mention[] = [];
    for (let i = all.length - 1; i >= 0; i--) {
      const end = all[i];
      if (turns.length && turns[turns.length - 1].turn === end.turn) continue;
      // Two blocks in one message: the first draws it.
      turns.push(end.block ? all.find((m) => m.block && m.turn === end.turn && m.message === end.message)! : end);
    }
    const newest = turns[0], now = seen.get(newest)!;
    for (const m of all) {
      const home = turns.find((t) => t.turn === m.turn)!;
      if (m !== home) {
        // An earlier call is a step of the work. An earlier message of this turn that placed it says where it went.
        out.set(m.key, m.block && m.message !== home.message ? { to: home.key } : "none");
        continue;
      }
      const at = seen.get(m)!;
      const updated = at.version !== undefined && now.version !== undefined ? now.version > at.version : now.calls > at.calls;
      out.set(m.key, m !== newest && updated ? { to: newest.key } : "draw");
    }
  }
  return out;
}
