// One view state. Follow the current step, footer and writing by default. The limit is the
// opening of the *current prose block*, not the turn. At that limit hold the first line at
// the top and offer the way back. The next step, action or answer frees the previous block.
// At idle show the whole final answer if it fits, otherwise keep its opening and the way back.
// Only a reader's gesture or disclosure chooses reading. Work and idle never end it.
//
//   event         following              holding                 reading
//   ------------  ---------------------  ----------------------  ---------------------
//   new block     follow, place once     follow, place once      read, note only
//   overflow      hold this opening      hold                    read
//   fits again    follow                 follow                  read
//   work / turn   follow                 follow                  read
//   leave         read                   read                    read
//   return        follow                 follow                  follow
//
// A block under a finger or pointer waits for lift. A scroll away passes it over, as does
// asking for the end. No replay on return or when opening a chat with a reply already there.
// Holding and reading both have exactly one way back. Count answers and messages from others
// received while reading, never work rows. With nothing to count the label is Latest.

export type ViewMode = "following" | "holding" | "reading";

export interface ViewState {
  mode: ViewMode;
  /** The reply last placed or passed over: never placed twice. */
  reply: string | null;
  /** A reply that began under a resting finger: placed when the finger lifts. */
  pending: string | null;
}

export type ViewEvent =
  /** A reply's first part is drawn. `resting`: a finger (or a scroll still coasting) is on the page. */
  | { type: "reply"; id: string; resting: boolean }
  /** The chat was opened with this reply already on the page, or the one in its place goes by another name now. */
  | { type: "noted"; id: string }
  /** The finger lifted with the end still followed. */
  | { type: "lift" }
  /** The end would push the block's opening off screen, or now fits below it. */
  | { type: "fit" }
  | { type: "overflow" }
  /** The turn works again after the reply (it was a report). */
  | { type: "work" }
  /** Another turn is the one being watched. */
  | { type: "turn" }
  /** The reader scrolled away from the end, or opened something that pushed the end out of view. */
  | { type: "leave" }
  /** The reader asked for the end. */
  | { type: "return" };

export type ViewEffect = "place" | "release";

export const VIEW_START: ViewState = { mode: "following", reply: null, pending: null };

/** The next state, and what the transcript has to do for it. A gesture passes over even the block still waiting for lift. */
export function viewStep(s: ViewState, e: ViewEvent): [ViewState, ViewEffect?] {
  switch (e.type) {
    case "reply":
      if (e.id === s.reply || (e.resting && e.id === s.pending)) return [s];
      if (s.mode === "reading") return [{ ...s, reply: e.id }];
      if (e.resting) return [{ ...s, pending: e.id }];
      return [{ mode: "following", reply: e.id, pending: null }, "place"];
    case "noted":
      return e.id === s.reply ? [s] : [{ ...s, reply: e.id, pending: null }];
    case "lift":
      return s.pending ? [{ mode: "following", reply: s.pending, pending: null }, "place"] : [s];
    case "overflow":
      return s.mode === "following" && s.reply ? [{ ...s, mode: "holding" }] : [s];
    case "fit":
      return s.mode === "holding" ? [{ ...s, mode: "following" }] : [s];
    case "work":
    case "turn":
      return [{ ...s, mode: s.mode === "reading" ? "reading" : "following", pending: null }, "release"];
    case "leave":
    case "return": {
      const mode = e.type === "leave" ? "reading" : "following";
      return s.mode === mode && !s.pending ? [s] : [{ mode, reply: s.pending ?? s.reply, pending: null }];
    }
  }
}

/** The way back to the end is offered: exactly while the reader is away from it. */
export function detached(s: ViewState): boolean {
  return s.mode !== "following";
}

/** Work, a partly visible answer and older history aren't unread messages. */
export function returnLabel(unread: number): string {
  return unread ? `${unread} new ${unread === 1 ? "message" : "messages"}` : "Latest";
}

/** A prose block: what the turn writes for the reader in one go, however many messages that takes, by its first row. */
export function replyId(turn: string, first: string): string {
  return `${turn}\n${first}`;
}
