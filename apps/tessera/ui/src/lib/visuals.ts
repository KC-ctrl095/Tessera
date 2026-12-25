// What an answer's Markdown needs to draw a visual in its place. This part is on the
// chat's first load. Where each visual goes (lib/visualCalls.ts), the visual itself and its
// sandboxed frame (lib/visualFrame.ts) load with the first one.
import { createContext } from "solid-js";
import type { Whiteboard } from "../proto/Whiteboard";
import type { Placed } from "./visualPlaces";

export const VisualPlacement = createContext<{
  board: (id: string) => Whiteboard | undefined;
  place: (key: string) => Placed | undefined;
  /** Scroll to a visual and read from there. */
  show: (el: HTMLElement) => void;
  /** The reader's wheel or finger is on a page in the chat: what it scrolls is the reader's. */
  hand: () => void;
  /** What the reader pressed in a visual changed its height. */
  resized: (el: HTMLElement) => void;
}>();

export type Placement = {
  owner: import("solid-js").Owner | null;
  board: (id: string) => Whiteboard | undefined;
  /** The key of the message's n-th block (lib/visualPlaces.ts `blockKey`). */
  key: (at: number) => string;
  place: (key: string) => Placed | undefined;
};
