// The one block under everything seen or heard in the chat: its name, below it the
// facts (or how far saving is, and where it went), and beside them ⋯ and Save.
import { Show, onMount } from "solid-js";
import { download, downloads, openSaved, placed, rejoinSaves, stopDownload, type SharedFile } from "../../lib/files";
import { finishing, savingLine } from "../../lib/mediaFacts";
import { isDesktopApp } from "../../lib/native";
import { isTauriMobile } from "../../lib/util";
import { Icon } from "../icons";
import type { Anchor } from "../primitives";
import { Ring } from "./MediaControls";

/** Save, how far it is (a tap stops it), then Open: one button, in the chat and in full screen. */
export function SaveButton(props: { file: SharedFile; class?: string }) {
  const f = () => props.file;
  const d = () => downloads[f().id];
  const at = () => d()?.phase;
  const opens = () => at() === "saved" && !!d()?.location;
  const word = () => (at() === "downloading" ? "Stop" : opens() ? "Open" : at() === "saved" ? "Saved" : "Save");
  const label = () => {
    if (at() === "downloading") return `Stop saving ${f().name}`;
    if (opens()) return `Open ${f().name}`;
    return `${at() === "saved" ? "Save again" : "Save"} ${isTauriMobile ? "to Downloads" : "on this device"}: ${f().name}`;
  };
  return (
    <button type="button" class={`btn btn-sm media-save ${props.class ?? ""}`} data-save={at() ?? "ready"} aria-label={label()} disabled={finishing(d())}
      onClick={(e) => { e.stopPropagation(); void (at() === "downloading" ? stopDownload(f().id) : opens() ? openSaved(f()) : download(f())); }}>
      <Show when={at() === "downloading"} fallback={<Icon name={opens() ? "external" : at() === "saved" ? "check" : "download"} size={17} />}>
        <Ring stop size={18} part={d()!.size ? d()!.received / d()!.size : 0} />
      </Show>
      <span class="media-word">{word()}</span>
    </button>
  );
}

export function MediaLine(props: { file: SharedFile; facts: string; menu?: (anchor: Anchor) => void }) {
  onMount(rejoinSaves);
  const d = () => downloads[props.file.id];
  const line = () => {
    const x = d();
    if (x?.phase === "downloading") return savingLine(x);
    if (x?.phase === "saved") return placed(x.place);
    return x?.phase === "error" ? x.error : props.facts;
  };
  return (
    <div class="media-line">
      <span class="media-text">
        <span class="media-name" title={props.file.name}>{props.file.name}</span>
        <span class="media-facts" classList={{ wrong: d()?.phase === "error" }} role={d() ? "status" : undefined}>{line()}</span>
      </span>
      <Show when={isDesktopApp && d()?.phase === "saved"}>
        <button type="button" class="icon-btn media-act" aria-label="Show in folder" data-tip="Show in folder" onClick={() => void openSaved(props.file, true)}><Icon name="folder" size={17} /></button>
      </Show>
      <Show when={props.menu}>
        <button type="button" class="icon-btn media-act shared-media-more" aria-label={`More for ${props.file.name}`} aria-haspopup="menu" onClick={(e) => props.menu!(e.currentTarget)}><Icon name="more" size={17} /></button>
      </Show>
      <SaveButton file={props.file} />
    </div>
  );
}
