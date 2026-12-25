import type { SessionInfo } from "../proto/SessionInfo";

export type ChildStatus = "running" | "waiting" | "ok" | "stopped" | "error" | "unknown";

/** A slot wait is explicit. Steps and loaded history are not signs of life. */
export function helperStatus(info: Pick<SessionInfo, "status" | "helper_queued" | "archived">): ChildStatus {
  switch (info.status) {
    case "running": return info.archived ? "unknown" : info.helper_queued ? "waiting" : "running";
    case "compacting":
    case "awaiting_approval": return info.archived ? "unknown" : "running";
    case "interrupted": return "stopped";
    case "error": return "error";
    default: return "ok";
  }
}
