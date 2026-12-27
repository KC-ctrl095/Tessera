// A command to run in a terminal, whole however narrow its place is, with a button that copies it.
import { CopyButton } from "./primitives";

export const CommandLine = (props: { text: string }) => (
  <div class="cmd-line">
    <code>{props.text}</code>
    <CopyButton text={() => props.text} label="Copy command" size={14} class="sm" />
  </div>
);
