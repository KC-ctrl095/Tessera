import type { ModelUsage } from "../proto/ModelUsage";
import type { UsageReport } from "../proto/UsageReport";

/** Old servers and periods without fast usage still have one row per model. */
export const modelUsageRows = (report: UsageReport) => report.by_model_tier ?? report.by_model;

export function usagePriceText(row: ModelUsage): string | undefined {
  if (!row.price) return;
  const rate = `$${row.price.input} in · $${row.price.output} out`;
  if (row.fast_price_fallback) return `${rate} (standard rate)`;
  return rate;
}
