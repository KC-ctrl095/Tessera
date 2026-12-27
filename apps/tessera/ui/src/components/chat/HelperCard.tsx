import { Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { ChildStatus } from "../../lib/helperStatus";
import { fmtDuration } from "../../lib/util";
import { Icon, Tessellate } from "../icons";

/**
 * One helper, the same in every state and wherever it is listed: how it stands, its name, what it does or what came
 * out in one line, its time. The whole row opens it. Only actions backed by a real child session are there.
 */
export function HelperCard(props: {
  name: string; role?: string; roleClass?: string;
  status: ChildStatus;
  elapsed?: number; activity: string;
  stop?: () => void; open?: () => void;
}) {
  return (
    <div class="subagent" role="listitem" data-status={props.status}>
      <Dynamic component={props.open ? "button" : "div"} type={props.open ? "button" : undefined} class="subagent-open" onClick={() => props.open?.()}>
        <span class="subagent-st">
          <Show when={props.status === "running"} fallback={<span class={`sq sq-${props.status === "waiting" ? "pending" : props.status}`} role="img" aria-label={props.status === "ok" ? "Done" : undefined} />}>
            <Tessellate size={9} label="Working" />
          </Show>
        </span>
        <span class="subagent-main">
          <span class="subagent-line">
            <span class="subagent-name" title={props.name}>{props.name}</span>
            <Show when={props.role}><span class={`badge subagent-role ${props.roleClass ?? ""}`}>{props.role}</span></Show>
            <span class="subagent-stats">{(props.elapsed ?? 0) >= 1000 ? fmtDuration(props.elapsed!) : ""}</span>
          </span>
          <span class="subagent-activity" title={props.activity}>{props.activity}</span>
        </span>
      </Dynamic>
      <Show when={props.stop}>
        <span class="subagent-actions"><button type="button" class="icon-btn sm" aria-label={`Stop ${props.name}`} data-tip="Stop" onClick={() => props.stop?.()}><Icon name="stop" size={13} /></button></span>
      </Show>
    </div>
  );
}
