import type { PlanCredits } from "../proto/PlanCredits";
import type { PlanLimit } from "../proto/PlanLimit";

/** Close to a limit from this share on (when the provider gives no status). */
const WARN_AT = 80;

export function levelOf(l: PlanLimit, credits?: PlanCredits) {
  const p = l.used_percent;
  if (l.status === "reached" || (p != null && p >= 100)) {
    return credits?.status === "available" || credits?.status === "unlimited" ? "credits" : "reached";
  }
  if (l.status === "warning" || (p != null && p >= WARN_AT)) return "warning";
  return "ok";
}

/** Keep the provider's balance as text, including its precision and separators. */
export function creditLine(credits: PlanCredits | undefined, over: boolean) {
  if (!credits) return;
  const prefix = over ? "Over the plan's limit. " : "";
  switch (credits.status) {
    case "available":
      return prefix + (credits.balance ? `${credits.balance} credits left.` : over ? "Using credits." : "Credits available.");
    case "unlimited":
      return prefix + "Credits are unlimited.";
    case "depleted":
      return "Credits depleted.";
    case "unavailable":
      return "No credits available.";
  }
}
